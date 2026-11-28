import { describe, it, expect } from "vitest";
import { parseUsdc as u } from "@surplus/core";
import { requireExecutorFor } from "../src/app";
import { openExecutor } from "../src/executor";

const KEY = "0x" + "11".repeat(32);
const RPC = "http://127.0.0.1:1";

describe("starting in real-swap mode", () => {
    it("refuses when a missing setting leaves no executor", () => {
        // each of these leaves the engine with nothing to send swaps through
        const cases = [
            openExecutor({ mainnetEnabled: true, rpcUrl: RPC, privateKey: "", spendCapUsdcMinor: u("0.50") }),
            openExecutor({ mainnetEnabled: true, rpcUrl: "", privateKey: KEY, spendCapUsdcMinor: u("0.50") }),
            openExecutor({ mainnetEnabled: true, rpcUrl: RPC, privateKey: KEY }),
        ];
        for (const execution of cases) {
            expect(execution.executor).toBeNull();
            expect(() => requireExecutorFor("mainnet", execution)).toThrow(/INVEST_MODE=mainnet needs a trading executor/);
        }
    });

    it("starts when the executor exists, and in sim whatever the executor", () => {
        const ready = openExecutor({ mainnetEnabled: true, rpcUrl: RPC, privateKey: KEY, spendCapUsdcMinor: u("0.50") });
        expect(ready.executor).not.toBeNull();
        expect(() => requireExecutorFor("mainnet", ready)).not.toThrow();
        expect(() => requireExecutorFor("sim", openExecutor({ mainnetEnabled: false }))).not.toThrow();
    });
});
