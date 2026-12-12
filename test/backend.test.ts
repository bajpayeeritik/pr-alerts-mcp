import { describe, expect, it } from "vitest";
import { derivedColumns, extractDbCalls, extractErrorLogs, extractRoutes } from "../src/extractors/backend.js";
import { parseSql } from "../src/extractors/sql.js";

const controller = `
package com.acme.orders;

@RestController
@RequestMapping("/api/v2/orders")
public class OrderController {
    private final OrderService orderService;

    @GetMapping("/{id}")
    public OrderDto get(@PathVariable Long id) {
        return orderService.getOrder(id);
    }

    @PostMapping(value = "/{id}/cancel")
    public void cancel(@PathVariable Long id) {
        orderService.cancelOrder(id);
    }

    @RequestMapping(value = "/search", method = RequestMethod.POST)
    public List<OrderDto> search(@RequestBody SearchRequest req) { return orderService.search(req); }
}
`;

const service = `
@Service
public class OrderService {
    private final OrderRepository orderRepository;
    private final JdbcTemplate jdbcTemplate;
    private final ObjectMapper objectMapper;

    public OrderDto getOrder(Long id) {
        return orderRepository.findById(id).map(mapper::toDto).orElseThrow();
    }

    @Transactional
    public void cancelOrder(Long id) {
        Order order = orderRepository.findById(id).orElseThrow();
        jdbcTemplate.update("UPDATE orders SET status = ?, cancelled_at = now() WHERE id = ?", "CANCELLED", id);
        auditRepository.save(new AuditEntry(id));
        log.error("Failed to publish cancellation event for order {}", id);
        String json = objectMapper.writeValueAsString(order);
    }
}
`;

const repo = `
public interface OrderRepository extends JpaRepository<Order, Long> {
    List<Order> findByStatusAndCreatedAtBefore(String status, Instant before);

    @Query(value = "SELECT o.* FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.customer_id = :cid", nativeQuery = true)
    List<Order> findWithItems(@Param("cid") Long customerId);
}
`;

describe("extractRoutes", () => {
  it("combines Spring class and method mappings", () => {
    const routes = extractRoutes("src/main/java/com/acme/orders/OrderController.java", controller);
    expect(routes.map((r) => `${r.method} ${r.path} ${r.handler}`)).toEqual([
      "GET /api/v2/orders/{id} get",
      "POST /api/v2/orders/{id}/cancel cancel",
      "POST /api/v2/orders/search search",
    ]);
    expect(routes[0].normalizedPath).toBe("/api/v2/orders/*");
  });

  it("finds Express, NestJS, Next.js, FastAPI and Go routes", () => {
    expect(extractRoutes("server/routes/orders.ts", `router.post('/orders/:id/refund', auth, handler)`).map((r) => `${r.method} ${r.path}`)).toEqual(["POST /orders/:id/refund"]);
    expect(
      extractRoutes("src/orders.controller.ts", `@Controller('orders')\nexport class C {\n @Get(':id')\n find() {}\n @Post()\n create() {}\n}`).map((r) => `${r.method} ${r.path} ${r.handler}`),
    ).toEqual(["GET /orders/:id find", "POST /orders create"]);
    expect(extractRoutes("app/api/orders/[id]/route.ts", `export async function GET(req) {}\nexport async function DELETE() {}`).map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/orders/:id",
      "DELETE /api/orders/:id",
    ]);
    expect(extractRoutes("app/routers/orders.py", `router = APIRouter(prefix="/orders")\n@router.get("/{order_id}")\nasync def get_order(order_id: int): ...`).map((r) => `${r.method} ${r.path} ${r.handler}`)).toEqual([
      "GET /orders/{order_id} get_order",
    ]);
    expect(extractRoutes("cmd/api/main.go", `r.GET("/orders/:id", h.GetOrder)`).map((r) => `${r.method} ${r.path} ${r.handler}`)).toEqual(["GET /orders/:id GetOrder"]);
  });
});

describe("extractDbCalls", () => {
  it("finds repository calls, raw SQL and skips ObjectMapper", () => {
    const calls = extractDbCalls("src/main/java/com/acme/orders/OrderService.java", service, false);
    const summary = calls.map((c) => `${c.operation} ${c.tables.join(",")} ${c.framework} ${c.enclosingFunction} [${c.columns.join(",")}]`);
    expect(summary).toContain("update orders jdbc cancelOrder [status,cancelled_at,id]");
    expect(summary).toContain("read orders repository getOrder [id]");
    expect(summary).toContain("upsert audits repository cancelOrder []");
    expect(summary.some((s) => s.includes("objects"))).toBe(false);
  });

  it("reads repository interfaces: derived queries and native @Query", () => {
    const calls = extractDbCalls("src/main/java/com/acme/orders/OrderRepository.java", repo, false);
    const summary = calls.map((c) => `${c.operation} ${c.tables.join(",")} ${c.framework} [${c.columns.join(",")}]`);
    expect(summary).toContain("read orders,order_items spring-data (native) [customer_id]");
    expect(summary).toContain("read orders spring-data (derived) [status,created_at]");
  });

  it("handles Knex, Prisma, Django and SQL migrations", () => {
    const knex = extractDbCalls("server/orders.ts", `await knex('orders').where('status', 'PENDING').update({ status: 'EXPIRED' });\n`, false);
    expect(knex.map((c) => `${c.operation} ${c.tables} [${c.columns}]`)).toEqual(["update orders [status]"]);

    const prisma = extractDbCalls("server/orders.ts", `const o = await prisma.orderItem.createMany({ data });`, false);
    expect(prisma.map((c) => `${c.operation} ${c.tables} ${c.tableConfidence}`)).toEqual(["insert OrderItem inferred"]);

    const migration = extractDbCalls(
      "db/migrations/V42__add_refunds.sql",
      `CREATE TABLE refunds (id bigserial primary key, order_id bigint not null, created_at timestamptz);\nALTER TABLE orders ADD COLUMN refund_status varchar(20);\nCREATE INDEX idx_refunds_order ON refunds(order_id);`,
      true,
    );
    expect(migration.map((c) => `${c.operation} ${c.tables} L${c.line}`)).toEqual(["ddl refunds L1", "ddl orders L2", "ddl refunds L3"]);
    expect(migration[1].columns).toEqual(["refund_status"]);
  });
});

describe("regex safety (CodeQL js/redos regressions)", () => {
  it("handles hostile GORM-like input in linear time", () => {
    const hostile = "db." + "Where(a(b)c(d)e".repeat(4000) + "!";
    const nested = "db." + "W(".repeat(5000) + ")".repeat(4999);
    const t0 = Date.now();
    extractDbCalls("internal/repo.go", hostile, false);
    extractDbCalls("internal/repo.go", nested, false);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("still parses normal GORM chains", () => {
    const calls = extractDbCalls("internal/repo.go", `err := db.Model(&Order{}).Where("status = ?", s).Updates(map[string]any{"status": "x"}).Error`, false);
    expect(calls.map((c) => `${c.operation} ${c.tables} [${c.columns}]`)).toEqual(["update orders [status]"]);
  });
});

describe("parseSql", () => {
  it("handles CTEs, upserts and JPQL entities", () => {
    expect(parseSql("WITH recent AS (SELECT * FROM orders WHERE created_at > now()) SELECT * FROM recent JOIN users u ON u.id = recent.user_id")).toMatchObject({
      operation: "read",
      tables: ["orders", "users"],
    });
    expect(parseSql("INSERT INTO carts (user_id, sku) VALUES (?, ?) ON CONFLICT (user_id, sku) DO UPDATE SET qty = carts.qty + 1")).toMatchObject({
      operation: "upsert",
      tables: ["carts"],
      columns: ["user_id", "sku"],
    });
    expect(parseSql("SELECT o FROM Order o WHERE o.status = :status")).toMatchObject({ tables: ["orders"], inferred: true, columns: ["status"] });
  });
});

describe("derivedColumns / extractErrorLogs", () => {
  it("derives columns from Spring Data method names", () => {
    expect(derivedColumns("findByStatusAndCreatedAtBefore")).toEqual(["status", "created_at"]);
    expect(derivedColumns("countByCustomerIdIn")).toEqual(["customer_id"]);
  });

  it("extracts searchable fragments from new error logs", () => {
    const logs = extractErrorLogs([
      { line: 10, text: `        log.error("Failed to publish cancellation event for order {}", id);` },
      { line: 11, text: `    logger.error(f"Refund {refund_id} rejected by gateway: {resp.status}")` },
      { line: 12, text: `    console.log("hello")` },
    ]);
    expect(logs.map((l) => l.searchText)).toEqual(["Failed to publish cancellation event for order", "rejected by gateway"]);
  });
});
