import { ConnectorConfigError, ConnectorError, type Connector, type ConnectorAccount } from "../types.js";
import { checkAbort, getCustomers } from "./http.js";

interface StripeConfig {
  readonly attributeMap: Readonly<Record<string, string>>;
  readonly opaque: boolean;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value as Fields : undefined;
}

function validMapKey(key: unknown): key is string {
  return typeof key === "string" && key.trim().length > 0 && !Object.hasOwn(Object.prototype, key);
}

function isCustomerId(value: unknown): value is string {
  return typeof value === "string" && /^cus_[A-Za-z0-9]+$/.test(value);
}

function listData(value: unknown): unknown[] {
  const data = fields(value)?.data;
  return Array.isArray(data) ? data : [];
}

function* subscriptionIdentifiers(value: unknown): Generator<unknown> {
  for (const rawSubscription of listData(value)) {
    const subscription = fields(rawSubscription);
    const items = listData(subscription?.items);
    for (const rawItem of items.length ? items : [subscription]) {
      const item = fields(rawItem);
      const plan = fields(item?.plan);
      const price = fields(item?.price);
      yield plan?.nickname;
      yield price?.nickname;
      yield price?.id ?? plan?.id;
    }
  }
}

function normalized(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function opaqueValues(customer: Fields): string[] {
  const shipping = fields(customer.shipping);
  const addresses = [fields(customer.address), fields(shipping?.address)];
  return [customer.name, customer.email, shipping?.name,
    ...addresses.flatMap((address) => [address?.line1, address?.line2])]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map(normalized);
}

function mapCustomer(customer: Fields, id: string, config: StripeConfig, token: string): ConnectorAccount {
  const attributes = new Map<string, string>();
  const privateValues = config.opaque ? opaqueValues(customer) : [];
  const metadata = fields(customer.metadata) ?? {};

  const canEmit = (value: unknown): value is string => {
    if (typeof value !== "string" || !value.trim() ||
      (token && value.includes(token)) || /[^\s@]+@[^\s@]+/.test(value)) return false;
    const comparable = normalized(value);
    return !privateValues.some((privateValue) =>
      comparable === privateValue || (privateValue.includes(" ") && comparable.includes(privateValue)));
  };

  const add = (target: string | undefined, value: unknown) => {
    if (target && !attributes.has(target) && canEmit(target) && canEmit(value)) attributes.set(target, value);
  };
  for (const [source, target] of Object.entries(config.attributeMap)) {
    if (Object.hasOwn(metadata, source)) add(target, metadata[source]);
  }
  for (const identifier of subscriptionIdentifiers(customer.subscriptions)) {
    if (typeof identifier === "string" && Object.hasOwn(config.attributeMap, identifier)) {
      add(config.attributeMap[identifier], identifier);
    }
  }

  const account: ConnectorAccount = { externalRef: id, attributes: Object.fromEntries(attributes) };
  if (!config.opaque && canEmit(customer.name)) account.displayName = customer.name;
  return account;
}

function customerPage(raw: unknown, token: string, cursor?: string | null) {
  const page = fields(raw);
  if (typeof page?.has_more !== "boolean" || !Array.isArray(page.data)) {
    throw new ConnectorError("invalid_response", "Stripe returned an invalid customer list");
  }
  const customers = page.data.map((rawCustomer: unknown) => {
    const customer = fields(rawCustomer);
    if (!customer || !isCustomerId(customer.id) || (token && customer.id.includes(token))) {
      throw new ConnectorError("invalid_response", "Stripe returned an invalid customer ID");
    }
    return { customer, id: customer.id };
  });
  if (!page.has_more) return { customers, nextCursor: null };
  const nextCursor = customers.at(-1)?.id;
  if (!nextCursor || nextCursor === cursor) {
    throw new ConnectorError("invalid_response", "Stripe did not advance the customer cursor");
  }
  return { customers, nextCursor };
}

function customerParams(limit: number) {
  return new URLSearchParams({ limit: String(limit), "expand[]": "data.subscriptions" });
}

const stripe: Connector<"accounts", StripeConfig> = {
  id: "stripe",
  kind: "accounts",
  displayName: "Stripe",

  validateConfig(raw) {
    const config = fields(raw);
    if (!config || Object.keys(config).some((key) => key !== "opaque" && key !== "attributeMap")) {
      throw new ConnectorConfigError("Stripe config only accepts opaque and attributeMap");
    }
    const { opaque = true, attributeMap = {} } = config;
    if (typeof opaque !== "boolean") {
      throw new ConnectorConfigError("Stripe opaque must be a boolean");
    }
    const mapping = fields(attributeMap);
    if (!mapping) throw new ConnectorConfigError("Stripe attributeMap must be an object");

    const entries: [string, string][] = [];
    for (const [source, target] of Object.entries(mapping)) {
      if (!validMapKey(source) || !validMapKey(target)) {
        throw new ConnectorConfigError("Stripe attributeMap requires non-empty, safe string keys and values");
      }
      entries.push([source, target]);
    }
    return { opaque, attributeMap: Object.fromEntries(entries) };
  },

  async check(_config, ctx) {
    const raw = await getCustomers(ctx, customerParams(1));
    customerPage(raw, ctx.credentials.token);
  },

  async list(config, ctx, { cursor, limit = 10, since } = {}) {
    checkAbort(ctx.signal);
    const pageSize = Number.isNaN(limit) ? 10 : Math.min(100, Math.max(1, Math.trunc(limit)));
    const params = customerParams(pageSize);
    if (cursor != null) {
      if (!isCustomerId(cursor) || (ctx.credentials.token && cursor.includes(ctx.credentials.token))) {
        throw new ConnectorConfigError("Stripe cursor must be a customer ID");
      }
      params.set("starting_after", cursor);
    }
    if (since !== undefined) {
      const timestamp = since.getTime();
      if (!Number.isFinite(timestamp)) throw new ConnectorConfigError("Stripe since must be a valid date");
      params.set("created[gte]", String(Math.max(0, Math.ceil(timestamp / 1000))));
    }

    const raw = await getCustomers(ctx, params);
    const { customers, nextCursor } = customerPage(raw, ctx.credentials.token, cursor);
    return {
      items: customers.map(({ customer, id }) => mapCustomer(customer, id, config, ctx.credentials.token)),
      nextCursor,
    };
  },
};

export default stripe;
