import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { analyzeFiles, applyApiEdits, type InputFile } from "../src/analyzer.js";
import { DEFAULT_CONFIG, deepMerge, type Config } from "../src/config.js";
import { renderAnalysis, renderPlan } from "../src/render.js";
import { createServer } from "../src/server.js";
import { StateStore } from "../src/state.js";

// ---------- fixture PR ---------------------------------------------------------------------------
const pageBase = `import { useEffect } from "react";
import { getOrders } from "../api/orders";

export default function OrdersPage() {
  useEffect(() => {
    getOrders();
  }, []);
  return <div />;
}
`;
const pageHead = `import { useEffect } from "react";
import { getOrders, cancelOrder } from "../api/orders";

export default function OrdersPage() {
  useEffect(() => {
    getOrders();
  }, []);

  const handleCancel = async (id) => {
    await cancelOrder(id);
  };

  return <button onClick={() => handleCancel(1)}>Cancel</button>;
}
`;
const api = `import axios from "axios";
const http = axios.create({ baseURL: "/api/v2" });

export const getOrders = () => http.get("orders");
export const cancelOrder = (id) => http.post(\`orders/\${id}/cancel\`);
`;
const controllerBase = `@RestController
@RequestMapping("/api/v2/orders")
public class OrderController {
    @GetMapping
    public List<OrderDto> list() { return orderService.list(); }
}
`;
const controllerHead = `@RestController
@RequestMapping("/api/v2/orders")
public class OrderController {
    @GetMapping
    public List<OrderDto> list() { return orderService.list(); }

    @PostMapping("/{id}/cancel")
    public void cancel(@PathVariable Long id) {
        orderService.cancelOrder(id);
    }
}
`;
const serviceBase = `@Service
public class OrderService {
    public List<OrderDto> list() {
        return orderRepository.findAll();
    }
}
`;
const serviceHead = `@Service
public class OrderService {
    public List<OrderDto> list() {
        return orderRepository.findAll();
    }

    @Transactional
    public void cancelOrder(Long id) {
        jdbcTemplate.update("UPDATE orders SET status = 'CANCELLED', cancel_reason = ? WHERE id = ?", reason, id);
        log.error("Cancellation event publish failed for order {}", id);
    }
}
`;
const migration = `ALTER TABLE orders ADD COLUMN cancel_reason varchar(255);
CREATE INDEX idx_orders_status ON orders(status);
`;

function patchFor(base: string | null, head: string): string {
  // crude full-file patch: mark lines that are not in base as added
  const baseLines = new Set((base ?? "").split("\n"));
  const lines = head.split("\n");
  return `@@ -1,${(base ?? "").split("\n").length} +1,${lines.length} @@\n` + lines.map((l) => (baseLines.has(l) ? ` ${l}` : `+${l}`)).join("\n");
}

const file = (path: string, base: string | null, head: string): InputFile => ({
  path,
  status: base === null ? "added" : "modified",
  additions: 1,
  deletions: 0,
  patch: patchFor(base, head),
  headContent: head,
  baseContent: base,
});

const files: InputFile[] = [
  file("web/src/pages/OrdersPage.tsx", pageBase, pageHead),
  file("orders-service/src/main/java/com/acme/OrderController.java", controllerBase, controllerHead),
  file("orders-service/src/main/java/com/acme/OrderService.java", serviceBase, serviceHead),
  file("orders-service/src/main/resources/db/migration/V7__cancel_reason.sql", null, migration),
];

const config: Config = deepMerge(DEFAULT_CONFIG, {
  services: [{ paths: ["orders-service/**"], apiPrefixes: ["/api/v2/orders"], applicationName: "prod", subsystemName: "orders-service", metabaseDatabaseId: 3 }],
  stateDir: mkdtempSync(join(tmpdir(), "pr-alerts-")),
});

const input = {
  ref: { owner: "acme", repo: "shop", number: 42, host: "github.com" },
  meta: { title: "Allow cancelling orders", url: "https://github.com/acme/shop/pull/42", author: "dev", headSha: "h", baseSha: "b", body: "" },
  files,
  fetchHead: async (p: string) => (p === "web/src/api/orders.ts" ? api : null),
  treePaths: ["web/src/pages/OrdersPage.tsx", "web/src/api/orders.ts"],
};

describe("end to end", () => {
  it("orders API calls through the service layer and links backend routes + DB calls", async () => {
    const a = await analyzeFiles(input, config);
    expect(a.apiCalls.map((c) => `${c.id} ${c.method} ${c.path} ${c.trigger} ${c.status} -> ${c.backendRoute ?? "-"}`)).toEqual([
      "A1 GET /api/v2/orders mount unchanged -> GET /api/v2/orders",
      "A2 POST /api/v2/orders/:id/cancel event new -> POST /api/v2/orders/{id}/cancel",
    ]);
    expect(a.apiCalls[1].callSite).toMatchObject({ file: "web/src/pages/OrdersPage.tsx", via: "cancelOrder" });

    const db = a.dbCalls.map((d) => `${d.operation} ${d.tables} ${d.status} ${d.route ?? "-"}`);
    expect(db).toContain("update orders new POST /api/v2/orders/{id}/cancel");
    expect(db).toContain("ddl orders new -");
    expect(db.some((d) => d.startsWith("read"))).toBe(false); // untouched findAll is not listed
    expect(a.errorLogs.map((l) => l.searchText)).toEqual(["Cancellation event publish failed for order"]);

    const md = renderAnalysis(a);
    expect(md).toContain("POST /api/v2/orders/:id/cancel");
    expect(md).toContain("update_api_calls");
  });

  it("builds a plan with Coralogix and Metabase sections scoped to changes", async () => {
    const a = await analyzeFiles(input, config);
    a.apiCallsConfirmed = true;
    const plan = renderPlan(a, config, "changed", true);
    expect(plan).toContain("A2 · POST /api/v2/orders/:id/cancel");
    expect(plan).not.toContain("A1 · GET");
    expect(plan).toContain("$d.http.path.matches(re2'/api/v2/orders/[^/]+/cancel/?$')");
    expect(plan).toContain(`http.method:"POST" AND http.path:/.*\\/api\\/v2\\/orders\\/[^\\/]+\\/cancel\\/?/ AND http.status_code:[500 TO 599]`);
    expect(plan).toContain("subsystem `orders-service`");
    expect(plan).toContain("4xx spike");
    expect(plan).toContain('http.message:"Cancellation event publish failed for order"'.replace("http.message", "message"));
    expect(plan).toContain("database errors (locks / constraints / pool)");
    // Metabase
    expect(plan).toContain("### orders");
    expect(plan).toContain("rows stuck in an intermediate state");
    expect(plan).toContain("WHERE status IN ('<INTERMEDIATE_STATE>')"); // never filter on the target state the PR writes
    expect(plan).toContain("sets `status` to CANCELLED (target state)");
    expect(plan).not.toContain("('cancel_reason')"); // SET column, not a filter column -> no index check
    expect(plan).not.toContain("Service: application `<APPLICATION>`");
    expect(plan).not.toContain("undefined");
    expect(plan).toContain("new columns being populated");
    expect(plan).toContain("database id 3");
  });

  it("applies review edits", async () => {
    const a = await analyzeFiles(input, config);
    const errors = applyApiEdits(a, [
      { op: "add", method: "get", path: "/api/v2/orders/{id}", position: 2, trigger: "event" },
      { op: "move", id: "A2", position: 1 },
      { op: "remove", id: "A1" },
      { op: "remove", id: "A99" },
    ]);
    expect(errors).toEqual(["remove: no call A99"]);
    expect(a.apiCalls.map((c) => `${c.id} ${c.method} ${c.path} ${c.status}`)).toEqual(["A2 POST /api/v2/orders/:id/cancel new", "A3 GET /api/v2/orders/{id} user-added"]);
  });
});

describe("MCP server", () => {
  it("exposes tools + prompt and enforces confirmation before planning", async () => {
    const store = new StateStore(config.stateDir);
    store.set(await analyzeFiles(input, config));

    const server = createServer(config, "test");
    const client = new Client({ name: "test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["analyze_pr", "check_prerequisites", "generate_alert_plan", "get_pr_analysis", "review_api_calls", "setup_observability_mcps", "update_api_calls", "update_db_calls"]);
    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toEqual(["pr_alerts"]);

    const pr = "https://github.com/acme/shop/pull/42";
    const blocked = await client.callTool({ name: "generate_alert_plan", arguments: { pr } });
    expect((blocked.content as Array<{ text: string }>)[0].text).toContain("has not been confirmed");

    const review = await client.callTool({ name: "review_api_calls", arguments: { pr } });
    expect((review.content as Array<{ text: string }>)[0].text).toContain("Ask the user to review");

    const upd = await client.callTool({ name: "update_api_calls", arguments: { pr: "acme/shop#42", operations: [{ op: "remove", id: "A1" }], confirm: true } });
    expect((upd.content as Array<{ text: string }>)[0].text).toContain("API list confirmed");

    const plan = await client.callTool({ name: "generate_alert_plan", arguments: { pr } });
    const planText = (plan.content as Array<{ text: string }>)[0].text;
    expect(planText).toContain("# Alert plan — acme/shop#42");
    expect(planText).toContain("Agent checklist");

    const missing = await client.callTool({ name: "get_pr_analysis", arguments: { pr: "acme/shop#7" } });
    expect(missing.isError).toBe(true);
    await client.close();
  });
});
