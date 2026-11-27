/**
 * Daily inference cap (experiment fork): AUTOMATON_MAX_INFERENCE_DAILY_CENTS
 * must stop routed inference once the day's recorded spend reaches it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";
import { MIGRATION_V6 } from "../state/schema.js";
import { InferenceBudgetTracker } from "../inference/budget.js";
import { DEFAULT_MODEL_STRATEGY_CONFIG } from "../types.js";

let db: BetterSqlite3.Database;

function spend(tracker: InferenceBudgetTracker, cents: number): void {
  tracker.recordCost({
    sessionId: "s",
    turnId: null,
    model: "claude-fable-5-2",
    provider: "anthropic",
    inputTokens: 1000,
    outputTokens: 100,
    costCents: cents,
    latencyMs: 10,
    tier: "normal",
    taskType: "agent_turn",
    cacheHit: false,
  });
}

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(MIGRATION_V6);
});

afterEach(() => {
  delete process.env.AUTOMATON_MAX_INFERENCE_DAILY_CENTS;
  db.close();
});

describe("daily inference cap", () => {
  it("allows calls under the cap and denies the call that would cross it", () => {
    process.env.AUTOMATON_MAX_INFERENCE_DAILY_CENTS = "300";
    const tracker = new InferenceBudgetTracker(db, DEFAULT_MODEL_STRATEGY_CONFIG);

    spend(tracker, 280);
    expect(tracker.checkBudget(15, "claude-fable-5-2").allowed).toBe(true);

    const denied = tracker.checkBudget(25, "claude-fable-5-2");
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/Daily budget exhausted/);
  });

  it("does nothing when the variable is unset", () => {
    const tracker = new InferenceBudgetTracker(db, DEFAULT_MODEL_STRATEGY_CONFIG);
    spend(tracker, 5000);
    expect(tracker.checkBudget(100, "claude-fable-5-2").allowed).toBe(true);
  });
});
