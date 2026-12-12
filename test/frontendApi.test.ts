import { describe, expect, it } from "vitest";
import { scanFrontendFile } from "../src/extractors/frontendApi.js";

const page = `
import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { getOrders, orderApi } from "@/api/orders";
import axios from "axios";

const API = "/api/v2";

export default function OrdersPage({ userId }) {
  const [orders, setOrders] = useState([]);

  useEffect(() => {
    fetch(\`\${API}/users/\${userId}/profile\`).then(r => r.json());
  }, []);

  useEffect(() => {
    axios.get("/api/v2/orders/summary", { params: { userId } });
  }, [userId]);

  const { data } = useQuery({ queryKey: ["orders"], queryFn: getOrders });

  const handleCancel = async (orderId) => {
    await axios.post(\`/api/v2/orders/\${orderId}/cancel\`, {});
  };

  const handleRefund = (id) => orderApi.refund(id);

  return <button onClick={() => fetch("/api/v2/telemetry", { method: "POST" })}>x</button>;
}
`;

const service = `
import axios from "axios";
const client = axios.create({ baseURL: "/api/v2" });

export async function getOrders() {
  const { data } = await client.get("orders");
  return data;
}

export const orderApi = {
  refund: (id) => client.post(\`orders/\${id}/refund\`),
  remove(id) { return client.delete(\`orders/\${id}\`); },
};
`;

describe("scanFrontendFile", () => {
  it("finds direct calls with method, path and trigger", () => {
    const scan = scanFrontendFile("src/pages/OrdersPage.tsx", page);
    const calls = scan.calls.map((c) => `${c.trigger} ${c.method} ${c.path}`);
    expect(calls).toContain("mount GET /api/v2/users/:userId/profile");
    expect(calls).toContain("effect GET /api/v2/orders/summary");
    expect(calls).toContain("event POST /api/v2/orders/:orderId/cancel");
    expect(calls).toContain("event POST /api/v2/telemetry");
    expect(scan.calls.every((c) => c.component === "OrdersPage")).toBe(true);
  });

  it("records call sites of imported helpers with their trigger", () => {
    const scan = scanFrontendFile("src/pages/OrdersPage.tsx", page);
    const sites = scan.callSites.filter((s) => s.callee === "getOrders" || s.callee === "orderApi.refund");
    expect(sites.map((s) => `${s.callee}:${s.trigger}`)).toEqual(["getOrders:mount", "orderApi.refund:event"]);
    expect(scan.imports.find((i) => i.source === "@/api/orders")?.names.map((n) => n.local)).toEqual(["getOrders", "orderApi"]);
  });

  it("resolves axios.create baseURL and registers helpers", () => {
    const scan = scanFrontendFile("src/api/orders.ts", service);
    const calls = scan.calls.map((c) => `${c.ownerKey} ${c.trigger} ${c.method} ${c.path}`);
    expect(calls).toEqual([
      "getOrders definition GET /api/v2/orders",
      "orderApi.refund definition POST /api/v2/orders/:id/refund",
      "orderApi.remove definition DELETE /api/v2/orders/:id",
    ]);
    expect(scan.helpers.has("getOrders")).toBe(true);
    expect(scan.helpers.has("orderApi.refund")).toBe(true);
    expect(scan.helpers.has(".refund")).toBe(true);
  });

  it("handles Angular HttpClient, RTK Query, GraphQL and Vue SFCs", () => {
    const angular = `
      @Injectable()
      export class OrderService {
        constructor(private http: HttpClient) {}
        list() { return this.http.get<Order[]>(\`\${environment.apiUrl}/orders\`); }
      }`;
    const a = scanFrontendFile("src/app/order.service.ts", angular);
    expect(a.calls.map((c) => `${c.ownerKey} ${c.method} ${c.path}`)).toEqual(["OrderService.list GET {apiUrl}/orders"]);

    const rtk = `
      export const ordersApi = createApi({
        endpoints: (builder) => ({
          getOrder: builder.query({ query: (id) => \`/orders/\${id}\` }),
          createOrder: builder.mutation({ query: (body) => ({ url: "/orders", method: "POST", body }) }),
        }),
      });`;
    const r = scanFrontendFile("src/store/ordersApi.ts", rtk);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /orders/:id", "POST /orders"]);
    expect([...r.rtkEndpoints.keys()]).toEqual(["getOrder", "createOrder"]);

    const gql = `
      const GET_ORDERS = gql\`query GetOrders { orders { id } }\`;
      export function Orders() { const { data } = useQuery(GET_ORDERS); return null; }`;
    const g = scanFrontendFile("src/Orders.jsx", gql);
    expect(g.calls.map((c) => `${c.trigger} ${c.method} ${c.path} ${c.graphqlOperation}`)).toEqual(["mount POST /graphql query GetOrders"]);

    const vue = `<template><button @click="save">x</button></template>
<script setup lang="ts">
import { onMounted } from "vue";
onMounted(async () => { await $fetch("/api/cart"); });
async function save() { await $fetch("/api/cart", { method: "PUT" }); }
</script>`;
    const v = scanFrontendFile("src/components/Cart.vue", vue);
    expect(v.calls.map((c) => `${c.trigger} ${c.method} ${c.path} L${c.line} ${c.component}`)).toEqual([
      "mount GET /api/cart L4 Cart",
      "event PUT /api/cart L5 Cart",
    ]);
  });

  it("reads SFC script blocks closed with whitespace (</script >)", () => {
    const v = scanFrontendFile("src/X.vue", `<script setup>\nonMounted(() => fetch("/api/x"))\n</script >`);
    expect(v.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/x"]);
    const w = scanFrontendFile("src/Y.vue", `<script>\nfetch("/api/y")\n</SCRIPT foo="bar">\n<script>\nfetch("/api/z")\n</script>`);
    expect(w.calls.map((c) => c.path)).toEqual(["/api/y", "/api/z"]);
  });

  it("ignores Map.get / URLSearchParams.get style calls", () => {
    const code = `
      const cache = new Map(); cache.get("/api/x");
      const params = new URLSearchParams(location.search); params.get("id");
      headers.get("content-type");`;
    expect(scanFrontendFile("src/x.ts", code).calls).toHaveLength(0);
  });
});
