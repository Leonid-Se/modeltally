import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import {
  buildHash, parseHash,
  type ParsedRoute, type RouteName,
} from "../../src/routes.js";
import type { ViewEnvelope } from "../../src/contract.js";
import "./styles.css";

const NAV: readonly { readonly name: RouteName; readonly label: string; readonly href: string }[] = [
  { name: "quota", label: "Quota", href: "#/quota" },
  { name: "spend", label: "Spend", href: "#/spend" },
  { name: "models", label: "Models", href: "#/models" },
  { name: "modelCard", label: "Model card", href: "#/models" },
  { name: "plan", label: "Plan", href: "#/plan" },
  { name: "rules", label: "Rules", href: "#/rules" },
  { name: "ruleDetail", label: "Rule detail", href: "#/rules" },
  { name: "status", label: "Data status", href: "#/status" },
  { name: "transfer", label: "Transfer", href: "#/transfer" },
];

const TITLES: Record<RouteName, string> = {
  quota: "Quota",
  spend: "Spend",
  models: "Models",
  modelCard: "Model card",
  plan: "Plan",
  rules: "Rules",
  ruleDetail: "Rule detail",
  status: "Data status",
  transfer: "Transfer",
};

// Client-owned localized strings (server sends codes only).
const ERROR_TEXT: Record<string, string> = {
  invalid_selector: "The link or filters are invalid.",
  not_found: "Nothing was found for this link.",
  sidecar_missing: "The sidecar database is missing. Start the server again after closing other programs that use it, or check the launch configuration.",
  source_missing: "The source database is missing.",
  unsupported_layout: "The sidecar database layout is unsupported. It is not migrated automatically.",
  schema_gate_failed: "The source database did not pass its schema check.",
  sidecar_busy: "The sidecar database is busy. Close the other program and restart the server.",
  io_failed: "The data could not be read.",
  internal_error: "Something went wrong while reading the data.",
};
const NOTICE_TEXT: Record<string, string> = {
  coverage_provisional: "Coverage is provisional: this is not proven account-wide coverage.",
  observation_reset_passed: "The reset time has passed.",
  observation_stale: "The observation is stale.",
  partial_facts_excluded: "Partial facts are excluded from totals.",
};
const UNKNOWN_TEXT: Record<string, string> = {
  not_recorded: "not recorded",
  no_source: "no source",
  insufficient_evidence: "insufficient evidence",
  incomparable_scope: "incomparable scope",
  unsupported: "unsupported",
  invalid_data: "invalid data",
  request_failed: "request failed",
};

function genericCodeText(map: Record<string, string>, code: string): string {
  return map[code] ?? "Unavailable.";
}

interface EnvelopeLike {
  readonly completeness?: string;
  readonly freshness?: string;
  readonly error?: { readonly code?: string };
  readonly notices?: readonly { readonly code?: string }[];
  readonly unknown?: readonly { readonly code?: string; readonly reason?: string }[];
  readonly data?: unknown;
}

function EnvelopeMessages(props: { readonly env: EnvelopeLike }) {
  return (
    <>
      <Show when={props.env.error?.code !== undefined}>
        <div class="state-box" role="alert">
          <p>{genericCodeText(ERROR_TEXT, props.env.error?.code ?? "")}</p>
        </div>
      </Show>
      <Show when={(props.env.notices ?? []).length > 0}>
        <ul>
          {(props.env.notices ?? []).map((n) => (
            <li>{genericCodeText(NOTICE_TEXT, n.code ?? "")}</li>
          ))}
        </ul>
      </Show>
      <Show when={props.env.completeness === "partial" || props.env.completeness === "unknown"}>
        <p>
          <span class="badge">{props.env.completeness}</span>
          {(props.env.unknown ?? []).map((u) => (
            <span class="badge">{`${u.code ?? "view"}: ${genericCodeText(UNKNOWN_TEXT, u.reason ?? "")}`}</span>
          ))}
        </p>
      </Show>
    </>
  );
}

function SectionFields(props: { readonly label: string; readonly section: EnvelopeLike }) {
  const data = () => (props.section.data ?? {}) as Record<string, unknown>;
  const rows = () => Object.entries(data()).filter(([, v]) => v !== undefined);
  return (
    <section aria-label={props.label}>
      <h3>{props.label}</h3>
      <p><span class="badge">{props.section.completeness ?? "unknown"}</span></p>
      <EnvelopeMessages env={props.section} />
      <Show when={rows().length > 0} fallback={<p>No data.</p>}>
        <dl>
          {rows().map(([k, v]) => (
            <>
              <dt>{k}</dt>
              <dd><code>{typeof v === "object" ? JSON.stringify(v) : String(v)}</code></dd>
            </>
          ))}
        </dl>
      </Show>
    </section>
  );
}

function StatusView(props: { readonly env: EnvelopeLike }) {
  const sections = (): [string, EnvelopeLike][] => {
    const data = (props.env.data ?? {}) as Record<string, unknown>;
    if (data["result"] !== undefined && typeof data["result"] === "object") {
      return [[String(data["section"] ?? "section"), data["result"] as EnvelopeLike]];
    }
    return Object.entries(data).filter(([, v]) => {
      return typeof v === "object" && v !== null && "completeness" in (v as object);
    }) as [string, EnvelopeLike][];
  };
  return (
    <>
      <EnvelopeMessages env={props.env} />
      {sections().map(([name, section]) => (
        <SectionFields label={name} section={section} />
      ))}
    </>
  );
}

function apiPathForRoute(route: ParsedRoute): string {
  const qs = new URLSearchParams(route.query).toString();
  const suffix = qs === "" ? "" : `?${qs}`;
  switch (route.name) {
    case "quota": return `/api/v1/quota${suffix}`;
    case "spend": return `/api/v1/spend${suffix}`;
    case "models": return `/api/v1/models${suffix}`;
    case "modelCard":
      return `/api/v1/models/${encodeURIComponent(route.pathParams["provider"] ?? "")}/${encodeURIComponent(route.pathParams["model"] ?? "")}${suffix}`;
    case "plan": return `/api/v1/plan${suffix}`;
    case "rules": return `/api/v1/rules${suffix}`;
    case "ruleDetail": return `/api/v1/rules/${encodeURIComponent(route.pathParams["id"] ?? "")}${suffix}`;
    case "status": return `/api/v1/status${suffix}`;
    case "transfer": return `/api/v1/transfer${suffix}`;
  }
}

type FetchState =
  | { readonly kind: "loading" }
  | { readonly kind: "envelope"; readonly env: ViewEnvelope<unknown> }
  | { readonly kind: "network_error" };

function RouteView(props: { readonly route: ParsedRoute }) {
  // The envelope is rendered by specialized views (Part 2 adds quota
  // and spend); until then every route shows its sections/status
  // honestly through the generic envelope rendering.
  const [state, setState] = createSignal<FetchState>({ kind: "loading" });
  createEffect(() => {
    const route = props.route;
    setState({ kind: "loading" });
    let cancelled = false;
    fetch(apiPathForRoute(route), { headers: { Accept: "application/json" } })
      .then(async (res) => {
        const body: unknown = await res.json().catch(() => undefined);
        if (cancelled) return;
        if (body !== null && typeof body === "object" && (body as { v?: unknown }).v === 1) {
          setState({ kind: "envelope", env: body as ViewEnvelope<unknown> });
        } else {
          setState({ kind: "network_error" });
        }
      })
      .catch(() => { if (!cancelled) setState({ kind: "network_error" }); });
    onCleanup(() => { cancelled = true; });
  });
  return (
    <Show when={state().kind === "envelope"} fallback={
      <p role="status">{state().kind === "loading" ? "Loading…" : "The data could not be loaded."}</p>
    }>
      {(() => {
        const env = (state() as { env: ViewEnvelope<unknown> }).env as unknown as EnvelopeLike;
        return props.route.name === "status"
          ? <StatusView env={env} />
          : (
            <>
              <EnvelopeMessages env={env} />
              <p>This view is not available in this build.</p>
            </>
          );
      })()}
    </Show>
  );
}

function App() {
  const [hash, setHash] = createSignal(window.location.hash);
  const onHash = () => setHash(window.location.hash);
  window.addEventListener("hashchange", onHash);
  onCleanup(() => window.removeEventListener("hashchange", onHash));

  const parsed = createMemo(() => parseHash(hash()));
  let mainEl: HTMLElement | undefined;
  let firstRoute = true;
  createEffect(() => {
    // Route changes move focus to main (Back/Forward included).
    void parsed();
    if (firstRoute) { firstRoute = false; return; }
    mainEl?.focus({ preventScroll: true });
  });

  const routeName = () => {
    const p = parsed();
    return p.kind === "route" ? p.route.name : undefined;
  };

  const title = () => {
    const p = parsed();
    if (p.kind === "route") return TITLES[p.route.name];
    if (p.kind === "not_found") return "Page not found";
    return "Invalid link";
  };

  return (
    <div class="layout">
      <nav class="primary" aria-label="Primary">
        <ul>
          {NAV.filter((item, idx, arr) => arr.findIndex((x) => x.href === item.href) === idx).map((item) => (
            <li>
              <a
                href={item.href}
                aria-current={routeName() === item.name ? "page" : undefined}
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main ref={(el: HTMLElement) => { mainEl = el; }} tabindex={-1}>
        <header>
          <h1>{title()}</h1>
        </header>
        <Show when={parsed().kind === "route"} fallback={
          <Show when={parsed().kind === "not_found"} fallback={
            <section class="state-box" aria-label="Invalid link">
              <h2>Invalid link</h2>
              <p>This link or its filters are invalid. Use the navigation to open a view.</p>
              <p><a href={buildHash(["quota"])}>Go to Quota</a></p>
            </section>
          }>
            <section class="state-box" aria-label="Page not found">
              <h2>Page not found</h2>
              <p>This page does not exist.</p>
              <p><a href={buildHash(["quota"])}>Go to Quota</a></p>
            </section>
          </Show>
        }>
          <RouteView route={(parsed() as { route: ParsedRoute }).route} />
        </Show>
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (root !== null) render(() => <App />, root);
