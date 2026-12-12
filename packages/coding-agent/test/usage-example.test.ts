import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import usage from "../examples/extensions/usage.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../src/core/extensions/index.ts";

const account = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } };
const token = `header.${Buffer.from(JSON.stringify(account)).toString("base64url")}.fixture`;

function setup() {
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const exec = vi.fn<ExtensionAPI["exec"]>();
	const api: Pick<ExtensionAPI, "registerCommand" | "exec" | "on"> = {
		on: vi.fn(),
		registerCommand(name, config) {
			expect(name).toBe("usage");
			command = config;
		},
		exec,
	};
	usage(api as ExtensionAPI);

	const notify = vi.fn();
	const getProviderAuth = vi.fn(async (provider: string) => ({
		source: "OAuth",
		auth: provider === "openai-codex" ? { apiKey: token } : { headers: { Authorization: "Bearer fixture-google" } },
	}));
	const request = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", request);
	const ctx = {
		ui: { notify },
		modelRegistry: { getProviderAuth },
		getContextUsage: () => ({ percent: 17 }),
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "assistant", usage: { totalTokens: 40 } } },
				{ type: "message", message: { role: "user" } },
				{ type: "message", message: { role: "assistant", usage: { totalTokens: 2 } } },
			],
		},
	} as unknown as ExtensionCommandContext;

	if (!command) throw new Error("Missing /usage");
	const { handler, getArgumentCompletions } = command;
	async function run(args: string) {
		await handler(args, ctx);
		return String(notify.mock.lastCall?.[0]);
	}
	return { run, exec, getProviderAuth, request, getArgumentCompletions };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("usage example", () => {
	it("completes supported options locally and replaces the full argument once", async () => {
		const { getArgumentCompletions, exec, getProviderAuth, request } = setup();
		const provider = new CombinedAutocompleteProvider([{ name: "usage", getArgumentCompletions }], process.cwd());
		for (const [input, expected] of [
			["", ["all", "local", "codex", "google", "agy"]],
			["GO", ["google"]],
			["co", ["codex"]],
			["codex", ["codex", "codex resets"]],
			["codex ", ["codex resets"]],
			["  CoDeX   re", ["codex resets"]],
		] as const) {
			const line = `/usage ${input}`;
			const suggestions = await provider.getSuggestions([line], 0, line.length, {
				signal: new AbortController().signal,
			});
			if (!suggestions) throw new Error(`No completions for ${line}`);
			expect(suggestions.items.map((item) => item.value)).toEqual(expected);
			for (const item of suggestions.items) {
				expect(item.description).toBeTruthy();
				const result = provider.applyCompletion([line], 0, line.length, item, suggestions.prefix);
				expect(result.lines).toEqual([`/usage ${item.value}`]);
			}
		}
		for (const leaf of ["local", "google", "codex resets", "codex auto", "codex redeem", "unknown"]) {
			expect(await getArgumentCompletions?.(leaf)).toBeNull();
		}
		expect(getProviderAuth).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	it("reads saved reset counts without using a CLI, exposing reset IDs or offering writes", async () => {
		const { run, exec, request } = setup();
		request
			.mockResolvedValueOnce(
				Response.json({
					rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0, id: "fixture-secret" },
				}),
			)
			.mockResolvedValueOnce(Response.json({}));
		const text = await run(" CoDeX   resets ");
		expect(text).toContain("1 saved reset · 0 usable now");
		expect(text).not.toMatch(/fixture|Bearer/);
		expect(await run("codex resets")).toContain("Saved reset count unavailable");
		expect(await run("codex redeem")).toContain("Try /usage");
		expect(await run("codex auto")).toContain("Try /usage");
		expect(request).toHaveBeenCalledTimes(2);
		for (const [url, init] of request.mock.calls) {
			expect(String(url)).toBe("https://chatgpt.com/backend-api/wham/usage");
			expect(init?.method ?? "GET").toBe("GET");
		}
		expect(exec).not.toHaveBeenCalled();
	});

	it("keeps local stats offline and rejects unrecognized scopes", async () => {
		const { run, exec, request, getProviderAuth } = setup();
		expect(await run("local")).toContain("42 branch tokens · 17% context used");
		expect(await run("other")).toContain("Try /usage");
		expect(getProviderAuth).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	it("isolates credentials and shows remaining percentages with their own windows", async () => {
		const { run, exec, request } = setup();
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-31T03:00:00Z"));
		request
			.mockResolvedValueOnce(
				Response.json({
					rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 },
					rate_limit: {
						primary_window: { limit_window_seconds: 18000, used_percent: 5 },
						secondary_window: { limit_window_seconds: 604800, used_percent: 100 },
					},
				}),
			)
			.mockResolvedValueOnce(Response.json({ remainingPercentage: 100, resetTime: "2027-01-01T08:00:00Z" }));
		const text = await run("");
		expect(text).toMatch(/Codex +\[█{9}▌\] +95% left +5h/);
		expect(text).toMatch(/Codex +\[─{10}\] +0% left +weekly/);
		expect(text).toMatch(/Google AI Ultra +\[█{10}\] +100% left +monthly +resets/);
		expect(text).toContain("resets in 1d 5h");
		expect(text).toContain("2 saved resets · 0 usable now");
		expect(text).not.toMatch(/fixture|Bearer/);
		expect(exec).not.toHaveBeenCalled();
		const [[codex, a], [google, b]] = request.mock.calls;
		expect(new URL(String(codex)).origin).toBe("https://chatgpt.com");
		expect(new Headers(a?.headers).get("authorization")).toBe(`Bearer ${token}`);
		expect(new Headers(a?.headers).get("chatgpt-account-id")).toBe("fixture-account");
		expect(new URL(String(google)).origin).toBe("https://generativelanguage.googleapis.com");
		expect(new Headers(b?.headers).get("authorization")).toBe("Bearer fixture-google");
		expect(new Headers(b?.headers).has("chatgpt-account-id")).toBe(false);
		expect([a?.redirect, b?.redirect]).toEqual(["error", "error"]);
	});

	it("compares the Google pools only on request and labels disabled limits and omits unrelated ones", async () => {
		const { run, exec, request } = setup();
		request.mockResolvedValue(Response.json({ remainingPercentage: 100 }));
		const buckets = [
			{ id: "gemini-weekly", remaining_fraction: 0 },
			{ id: "gemini-5h", disabled: true, remaining_fraction: 1 },
			{ id: "3p-weekly", remaining_fraction: 0.35 },
		];
		exec.mockResolvedValue({
			code: 0,
			killed: false,
			truncated: false,
			stderr: "private",
			stdout: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets }] } } }),
		});
		const text = await run("agy");
		expect(exec).toHaveBeenCalledWith("agy", ["usage", "--json"], expect.objectContaining({ timeout: 8000 }));
		expect(text).toMatch(/100% left +monthly/);
		expect(text).toMatch(/Antigravity +\[─{10}\] +0% left +weekly/);
		expect(text).toContain("Limit reached");
		expect(text).toContain("5h disabled");
		expect(text).not.toMatch(/left +5h|35%|private/);
	});

	it("shows only reported Codex windows and both active Gemini limits", async () => {
		const { run, exec, request } = setup();
		request.mockResolvedValueOnce(
			Response.json({
				rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 7 } },
			}),
		);
		const single = await run("codex");
		expect(single).toMatch(/93% left +weekly/);
		expect(single).not.toMatch(/5h|saved reset/);
		request.mockResolvedValueOnce(Response.json({ remainingPercentage: 91 }));
		const buckets = [
			{ id: "gemini-weekly", remaining_fraction: 0.78 },
			{ id: "gemini-5h", remaining_fraction: 0.21 },
		];
		exec.mockResolvedValue({
			code: 0,
			killed: false,
			truncated: false,
			stderr: "",
			stdout: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets }] } } }),
		});
		const dual = await run("agy");
		expect(dual).toMatch(/78% left +weekly/);
		expect(dual).toMatch(/21% left +5h/);
		expect(dual).not.toContain("disabled");
	});

	it("isolates failures and never turns missing data into a balance", async () => {
		const { run, exec, request, getProviderAuth } = setup();
		exec.mockRejectedValue(new Error("private"));
		request.mockResolvedValueOnce(Response.json({ remainingPercentage: 0 }));
		const text = await run("agy");
		expect(text).toMatch(/0% left +monthly/);
		expect(text).toContain("Check agy usage");
		expect(text).not.toContain("private");
		request.mockResolvedValueOnce(Response.json({ remainingPercentage: -1 }));
		expect(await run("google")).toContain("Balance unavailable");
		getProviderAuth.mockResolvedValueOnce({ source: "API key", auth: { apiKey: "private" } });
		expect(await run("codex")).toContain("/login openai-codex");
		expect(request).toHaveBeenCalledTimes(2);
	});
});
