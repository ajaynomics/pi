import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

// A DNS outage that outlasts maxRetries ended the run on an error, and agent-loop takes no queued
// follow-up or steer on that path: mail delivered during the outage sat unanswered until something
// outside the session started a new run. Network errors now keep backing off, within a budget.

const outage = (count: number, errorMessage: string) =>
	Array.from({ length: count }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage }));

const retry = { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 2 };

describe("AgentSession retry through a network outage", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps backing off past maxRetries on network errors, then answers the queued follow-up", async () => {
		const harness = await createHarness({ settings: { retry } });
		harnesses.push(harness);
		harness.setResponses([
			...outage(9, "Provider finish_reason: network_error"),
			fauxAssistantMessage("recovered"),
			fauxAssistantMessage("answered the mail"),
		]);
		const retryEvents: string[] = [];
		let queued: Promise<unknown> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") {
				retryEvents.push(`start:${event.attempt}`);
				queued ??= harness.session.followUp("Mail delivered during the outage");
			}
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		await harness.session.prompt("test");
		await queued;

		expect(retryEvents).toEqual([...Array.from({ length: 9 }, (_, i) => `start:${i + 1}`), "end:true"]);
		// Nine failures, the recovered turn, then the follow-up's turn.
		expect(harness.faux.state.callCount).toBe(11);
		expect(JSON.stringify(harness.session.messages)).toContain("Mail delivered during the outage");
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(harness.session.isRetrying).toBe(false);
		expect(harness.session.isStreaming).toBe(false);
	});

	it("keeps backing off past maxRetries on a DNS failure, then answers the queued steer", async () => {
		const harness = await createHarness({ settings: { retry } });
		harnesses.push(harness);
		harness.setResponses([
			...outage(9, "Connection error.: getaddrinfo EAI_AGAIN api.example.com"),
			fauxAssistantMessage("recovered"),
			fauxAssistantMessage("answered the steer"),
		]);
		const retryEvents: string[] = [];
		let queued: Promise<unknown> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") queued ??= harness.session.steer("Steer delivered during the outage");
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		await harness.session.prompt("test");
		await queued;

		expect(retryEvents).toEqual(["end:true"]);
		expect(harness.faux.state.callCount).toBeGreaterThan(9);
		expect(JSON.stringify(harness.session.messages)).toContain("Steer delivered during the outage");
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(harness.session.pendingMessageCount).toBe(0);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("stops backing off on network errors once the 30-minute budget is spent", async () => {
		const harness = await createHarness({ settings: { retry: { ...retry, maxRetries: 2 } } });
		harnesses.push(harness);
		harness.setResponses(outage(10, "Request timed out."));
		// Each retry moves the clock 11 minutes: retries 1-2 are the count, 3 starts at 22 minutes,
		// and a 4th would start at 33, past the budget.
		const start = Date.now();
		let offsetMs = 0;
		vi.spyOn(Date, "now").mockImplementation(() => start + offsetMs);
		const retryEvents: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") {
				retryEvents.push(`start:${event.attempt}`);
				offsetMs += 11 * 60 * 1000;
			}
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});

		await harness.session.prompt("test");

		expect(retryEvents).toEqual(["start:1", "start:2", "start:3", "end:false"]);
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("still stops at maxRetries on errors that are not network failures", async () => {
		const harness = await createHarness({ settings: { retry: { ...retry, maxRetries: 2 } } });
		harnesses.push(harness);
		harness.setResponses(outage(5, "overloaded_error"));

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_end").at(-1)).toMatchObject({ success: false });
	});
});
