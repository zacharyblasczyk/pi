/**
 * Run pi -e ./usage.ts. /usage reads the Codex and Google AI Ultra allowances
 * with the current Pi logins. /usage local stays offline. /usage agy compares
 * Google's separate allowances by also running the official agy usage --json.
 *
 * These provider response formats can change. Keep tokens, account details
 * and raw responses out of notifications, session entries and model context.
 */
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext, ThemeColor } from "@earendil-works/pi-coding-agent";

const providers = {
	"openai-codex": { name: "Codex", url: "https://chatgpt.com/backend-api/wham/usage" },
	"google-ai-ultra": {
		name: "Google AI Ultra",
		url: "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota",
	},
} as const;
type Provider = keyof typeof providers;
type Platform = (typeof providers)[Provider]["name"] | "Antigravity";
type Allowance = { window: string; left: number; reset?: number };
type Report = { name: Platform; windows: Allowance[]; note?: string };

const options = {
	all: "Show both Pi subscriptions",
	local: "Show branch tokens and context offline",
	codex: "Show Codex limits and saved resets",
	google: "Show the Google AI Ultra allowance in Pi",
	agy: "Compare Google AI Ultra and Antigravity",
	"codex resets": "Show saved and usable reset counts",
};

export default function usage(pi: ExtensionAPI) {
	let generation = 0;
	// Tab closes the menu. Keep the next option visible only while the
	// completed parent is still in the editor.
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: current.triggerCharacters,
			shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
			getSuggestions: current.getSuggestions.bind(current),
			applyCompletion(...args) {
				const result = current.applyCompletion(...args);
				if (result.lines.length === 1 && result.lines[0] === "/usage codex") {
					let visible = true;
					ctx.ui.setWidget("usage-options", (_tui, theme) => ({
						invalidate() {},
						render(width) {
							visible = visible && ctx.ui.getEditorText().trimEnd() === "/usage codex";
							const hint = `resets · ${options["codex resets"]}`;
							return visible ? [theme.fg("muted", hint.slice(0, width))] : [];
						},
					}));
				}
				return result;
			},
		}));
	});
	pi.registerCommand("usage", {
		description: "Show branch tokens and subscription limits · type a space for options",
		getArgumentCompletions(input) {
			const prefix = input.trimStart().toLowerCase().replace(/\s+/g, " ");
			// Pi replaces the whole argument. Keep the exact parent selected
			// so accepting it never changes the command to a child.
			const items = Object.entries(options)
				.filter(([value]) => {
					if (prefix === "codex") return value === prefix || value.startsWith("codex ");
					return value !== prefix && value.startsWith(prefix) && !value.slice(prefix.length).includes(" ");
				})
				.map(([value, description]) => ({ value, label: value, description }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const scope = args.trim().toLowerCase().replace(/\s+/g, " ") || "all";
			if (!Object.hasOwn(options, scope)) {
				ctx.ui.notify("Try /usage [all|local|codex [resets]|google|agy]", "warning");
				return;
			}

			const id = ++generation;
			const reports: Report[] = [];
			const pending: Promise<void>[] = [];
			const summary = branchStats(ctx);
			const show = () => ctx.ui.notify(renderUsage(ctx, summary, reports), "info");
			// The TUI replaces consecutive notifications in place. Reserve rows so
			// providers can finish independently without rearranging the display.
			function add(name: Platform, lookup: Promise<Report>) {
				const index = reports.push({ name, windows: [], note: "Checking…" }) - 1;
				pending.push(
					lookup.then((report) => {
						reports[index] = report;
						if (process.stdout.isTTY && id === generation) show();
					}),
				);
			}
			if (scope === "all" || scope === "codex" || scope === "codex resets")
				add("Codex", subscription("openai-codex", ctx, scope === "codex resets"));
			if (scope === "all" || scope === "google" || scope === "agy")
				add("Google AI Ultra", subscription("google-ai-ultra", ctx));
			if (scope === "agy") add("Antigravity", antigravity(pi));
			if (process.stdout.isTTY) show();
			await Promise.all(pending);
			if (!process.stdout.isTTY) show();
		},
	});
}

async function subscription(provider: Provider, ctx: ExtensionCommandContext, resetsOnly = false): Promise<Report> {
	const { name, url } = providers[provider];
	const unavailable = { name, windows: [], note: "Balance unavailable" };
	const login = { name, windows: [], note: `Check /login ${provider}` };
	try {
		const resolved = await ctx.modelRegistry.getProviderAuth(provider);
		if (resolved?.source !== "OAuth") return login;

		// Send only this provider's credentials to its fixed origin.
		const headers = new Headers();
		headers.set("Cache-Control", "no-store");
		if (provider === "openai-codex") {
			const token = resolved.auth.apiKey;
			if (!token) return login;
			const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
			const account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
			if (typeof account !== "string" || !account) return unavailable;
			headers.set("ChatGPT-Account-Id", account);
			headers.set("Authorization", `Bearer ${token}`);
		} else {
			const auth = resolved.auth.headers;
			const bearer = auth?.Authorization ?? auth?.authorization;
			if (!bearer?.startsWith("Bearer ")) return login;
			headers.set("Authorization", bearer);
		}
		const response = await fetch(url, {
			headers,
			signal: AbortSignal.timeout(8000),
			redirect: "error",
		});
		if (!response.ok) {
			await response.body?.cancel();
			return response.status === 401 ? login : unavailable;
		}
		const data: unknown = await response.json();
		if (!record(data)) return unavailable;
		if (provider === "google-ai-ultra") {
			if (!percentage(data.remainingPercentage)) return unavailable;
			const reset = typeof data.resetTime === "string" ? Date.parse(data.resetTime) : undefined;
			return {
				name,
				windows: [{ window: "monthly", left: data.remainingPercentage, reset }],
				note: "Shared by Pi and other eligible apps",
			};
		}

		const windows: Allowance[] = [];
		if (record(data.rate_limit)) {
			for (const w of [data.rate_limit.primary_window, data.rate_limit.secondary_window]) {
				if (!record(w) || !percentage(w.used_percent)) continue;
				const seconds = w.limit_window_seconds;
				let window = "limit";
				if (seconds === 604800) window = "weekly";
				else if (typeof seconds === "number" && seconds > 0 && Number.isSafeInteger(seconds)) {
					window = seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds}s`;
				}
				const reset = typeof w.reset_at === "number" ? w.reset_at * 1000 : undefined;
				windows.push({ window, left: 100 - w.used_percent, reset });
			}
		}
		const resets = data.rate_limit_reset_credits;
		const count = record(resets) ? resets.available_count : undefined;
		let note: string | undefined;
		if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
			note = `${count} saved reset${count === 1 ? "" : "s"}`;
			const applicable = record(resets) ? resets.applicable_available_count : undefined;
			if (typeof applicable === "number" && Number.isInteger(applicable) && applicable >= 0 && applicable <= count) {
				note += ` · ${applicable} usable now`;
			}
		}
		if (resetsOnly) return { name, windows: [], note: note ?? "Saved reset count unavailable" };
		return windows.length || note ? { name, windows, note } : unavailable;
	} catch {
		return unavailable;
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function percentage(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value <= 100;
}

async function antigravity(pi: ExtensionAPI): Promise<Report> {
	const name = "Antigravity";
	const unavailable: Report = { name, windows: [], note: "Check agy usage" };
	try {
		const result = await pi.exec("agy", ["usage", "--json"], {
			cwd: homedir(),
			timeout: 8000,
			maxBuffer: 256 * 1024,
		});
		if (result.code !== 0 || result.truncated || result.killed) return unavailable;
		const reply: unknown = JSON.parse(result.stdout);
		if (!record(reply) || reply.status !== "SUCCESS" || !record(reply.command) || reply.command.name !== "usage")
			return unavailable;
		const data = reply.command.data;
		if (!record(data) || !Array.isArray(data.groups)) return unavailable;
		const windows: Allowance[] = [];
		let disabled = false;
		for (const group of data.groups) {
			if (!record(group) || !Array.isArray(group.buckets)) continue;
			for (const bucket of group.buckets) {
				if (!record(bucket)) continue;
				if (bucket.disabled) {
					if (bucket.id === "gemini-5h") disabled = true;
					continue;
				}
				if (bucket.id !== "gemini-weekly" && bucket.id !== "gemini-5h") continue;
				const fraction = bucket.remaining_fraction;
				if (typeof fraction !== "number" || !percentage(fraction * 100)) continue;
				const reset = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : undefined;
				windows.push({ window: bucket.id === "gemini-weekly" ? "weekly" : "5h", left: fraction * 100, reset });
			}
		}
		const note = `Gemini quota for the Antigravity CLI account${disabled ? " · 5h disabled" : ""}`;
		return windows.length ? { name, windows, note } : unavailable;
	} catch {
		return unavailable;
	}
}

const colors: Record<Platform | "Pi", ThemeColor> = {
	Pi: "accent",
	Codex: "syntaxNumber",
	"Google AI Ultra": "mdLink",
	Antigravity: "mdHeading",
};

function branchStats(ctx: ExtensionCommandContext): string {
	const used = ctx.getContextUsage()?.percent;
	const context = used == null ? "" : ` · ${Math.round(used)}% context used`;
	let tokens = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message" && entry.message.role === "assistant") tokens += entry.message.usage.totalTokens;
	}
	return ` · ${tokens.toLocaleString()} branch tokens${context}`;
}

function countdown(ms: number): string {
	if (ms <= 0) return "reset time passed";
	const seconds = Math.ceil(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
	if (hours) return `resets in ${hours}h ${minutes % 60}m`;
	return `resets in ${minutes}m ${seconds % 60}s`;
}

function renderUsage(ctx: ExtensionCommandContext, summary: string, reports: Report[]): string {
	const theme = process.stdout.isTTY && !process.env.NO_COLOR ? ctx.ui.theme : undefined;
	const paint = (color: ThemeColor, text: string) => (theme ? theme.fg(color, text) : text);
	const bold = (text: string) => (theme ? theme.bold(text) : text);
	const lines = [bold(paint(colors.Pi, "Pi")) + paint("text", summary)];
	for (const { name, windows, note } of reports) {
		const color = colors[name];
		const title = bold(paint(color, name)) + " ".repeat(16 - name.length);
		if (!windows.length && note) {
			lines.push(title + paint("text", note));
			continue;
		}
		for (const { window, left, reset } of windows) {
			const units = left === 0 ? 0 : left === 100 ? 20 : Math.max(1, Math.min(19, Math.round(left / 5)));
			const fill = "█".repeat(Math.floor(units / 2)) + (units % 2 ? "▌" : "");
			const bar =
				paint("text", "[") + paint(color, fill) + paint("muted", "─".repeat(10 - fill.length)) + paint("text", "]");
			const pct =
				left > 0 && left < 0.01 ? "<0.01" : left > 99.99 && left < 100 ? ">99.99" : Number(left.toFixed(2));
			const value = bold(paint("text", `${pct}% left`.padStart(9)));
			const time = new Date(reset ?? NaN);
			const meter = process.stdout.columns < 54 ? "" : `${bar} `;
			let line = `${title}${meter}${value}  ${paint("text", window)}`;
			if (Number.isFinite(time.valueOf())) {
				const when = time.toLocaleString(undefined, {
					month: "short",
					day: "numeric",
					hour: "numeric",
					minute: "2-digit",
					timeZoneName: "short",
				});
				const detail = `${countdown(time.getTime() - Date.now())} · ${when}`;
				const padding =
					process.stdout.columns < 53 + detail.length ? "\n  " : " ".repeat(Math.max(1, 9 - window.length));
				line += padding + paint("text", detail);
			}
			lines.push(line);
		}
		if (windows.some((w) => w.left === 0)) lines.push(paint("text", "  Limit reached"));
		if (note) lines.push(paint("text", `  ${note}`));
	}
	return lines.join("\n");
}
