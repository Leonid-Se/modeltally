import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import {
  buildHash, parseHash,
  type ParsedRoute, type RouteName,
} from "../../src/routes.js";
import type {
  ExactCost, Percent, PercentDelta, Provenance, QuotaData, Section,
  SpendDetailData, SpendListData, SpendResponseData, TariffReportView,
  ViewEnvelope,
} from "../../src/contract.js";
import {
  isoToWallInput, localOffsetEastMinutes, wallTimeToIso,
} from "../../src/datetime.js";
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

function formatScaledPercent(scaled: string): string {
  let value: bigint;
  try { value = BigInt(scaled); } catch { return scaled; }
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${whole.toString()}${frac === "" ? "" : `.${frac}`}%`;
}

function ModelCardLink(props: { readonly provider?: string; readonly model?: string }) {
  const { provider, model } = props;
  if (provider === undefined || model === undefined) return null;
  return <a href={buildHash(["models", provider, model])}>Open model card</a>;
}

function TimeText(props: { readonly ms: number }) {
  const d = new Date(props.ms);
  const iso = d.toISOString();
  const local = d.toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "medium", timeZoneName: "short",
  });
  return <time dateTime={iso} title={iso}>{`${local} (${iso})`}</time>;
}

function ExactAmount(props: { readonly amount?: ExactCost }) {
  return props.amount !== undefined
    ? <code>{props.amount.value}</code>
    : <span>unknown</span>;
}

function PercentText(props: { readonly value?: Percent }) {
  return <span>{props.value !== undefined ? formatScaledPercent(props.value.value) : "unknown"}</span>;
}

function Breadcrumbs(props: {
  readonly trail: readonly { readonly label: string; readonly href?: string }[];
}) {
  return (
    <nav aria-label="Breadcrumb">
      <ol>
        {props.trail.map((item, i) => (
          <li>
            {item.href !== undefined && i < props.trail.length - 1
              ? <a href={item.href}>{item.label}</a>
              : <span aria-current="page">{item.label}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function ProvenanceSummary(props: { readonly provenance?: Provenance }) {
  const p = props.provenance;
  if (p === undefined) return <span>unknown</span>;
  const hasAny = (p.snapshots ?? []).length > 0 || (p.devices ?? []).length > 0 ||
    (p.priceGenerations ?? []).length > 0 || (p.pricingBases ?? []).length > 0;
  if (!hasAny) return <span>sidecar</span>;
  return (
    <span>
      {(p.snapshots ?? []).map((s) => (
        <span>
          {"snapshot "}
          <code>{s.id}</code>
          {` (${s.sourceKind}, fetched `}
          <TimeText ms={s.fetchedAtMs} />
          {") "}
        </span>
      ))}
      {(p.pricingBases ?? []).length > 0 ? <span>{`basis: ${(p.pricingBases ?? []).join(", ")} `}</span> : null}
      {(p.priceGenerations ?? []).length > 0
        ? <span>{`price generations: ${(p.priceGenerations ?? []).join(", ")} `}</span> : null}
      {(p.devices ?? []).map((d) => (
        <span>
          {`device (${d.origin})`}
          {d.deviceId !== undefined ? <>: <code>{d.deviceId}</code></> : ": unattributed"}
          {" "}
        </span>
      ))}
    </span>
  );
}

function FactLinks(props: { readonly factIds?: readonly string[] }) {
  const ids = props.factIds ?? [];
  if (ids.length === 0) return null;
  const link = (id: string) => (
    <a href={buildHash(["spend"], { section: "fact", id })}>{id}</a>
  );
  if (ids.length === 1) {
    return <span> <a href={buildHash(["spend"], { section: "fact", id: ids[0] as string })}>Open fact detail</a></span>;
  }
  return (
    <details>
      <summary>{`${ids.length} fact details`}</summary>
      <ul>{ids.map((id) => <li>{link(id)}</li>)}</ul>
    </details>
  );
}

function CliCommandsHint() {
  return (
    <p>
      {"Data-producing commands (run on the server, not in the browser): "}
      <code>modeltally ingest</code>, <code>modeltally price</code>, <code>modeltally sync</code>
    </p>
  );
}

function QuotaView(props: { readonly env: ViewEnvelope<QuotaData> }) {
  const data = () => props.env.data;
  const windows = () => data()?.windows;
  const reconciliation = () => data()?.reconciliation;
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <section aria-label="Last observation">
        <h2>Last observation</h2>
        <Show when={windows()?.data !== undefined} fallback={<EnvelopeMessages env={windows() ?? props.env} />}>
          <Show when={(windows()?.data ?? []).length > 0} fallback={
            <div class="state-box"><p>No provider observation recorded.</p><CliCommandsHint /></div>
          }>
            <table>
              <caption>Last observed provider windows (stored observations, not live quota)</caption>
              <thead>
                <tr>
                  <th scope="col">Account scope</th>
                  <th scope="col">Window</th>
                  <th scope="col">Status</th>
                  <th scope="col">Used (reported)</th>
                  <th scope="col">Reset</th>
                  <th scope="col">Observed at</th>
                </tr>
              </thead>
              <tbody>
                {(windows()?.data ?? []).map((w) => (
                  <tr>
                    <td>{w.accountScope}</td>
                    <td>{w.windowKey}</td>
                    <td>{w.status}{w.resetPassed === true ? " — reset passed" : ""}</td>
                    <td><PercentText value={w.usedPercent} /></td>
                    <td>{w.resetsAtMs !== undefined ? <TimeText ms={w.resetsAtMs} /> : "unknown"}</td>
                    <td><TimeText ms={w.observedAtMs} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
      <section aria-label="Reconcile">
        <h2>Reconcile</h2>
        <Show when={reconciliation()?.data !== undefined} fallback={<EnvelopeMessages env={reconciliation() ?? props.env} />}>
          <Show when={(reconciliation()?.data ?? []).length > 0} fallback={
            <div class="state-box"><p>No computed comparison is available.</p></div>
          }>
            <table>
              <caption>Computed vs reported percent (provisional in this version; no verdict)</caption>
              <thead>
                <tr>
                  <th scope="col">Account scope</th>
                  <th scope="col">Window</th>
                  <th scope="col">Status</th>
                  <th scope="col">Computed</th>
                  <th scope="col">Reported</th>
                  <th scope="col">Reported range</th>
                  <th scope="col">Difference (computed − reported)</th>
                </tr>
              </thead>
              <tbody>
                {(reconciliation()?.data ?? []).map((r) => (
                  <tr>
                    <td>{r.accountScope}</td>
                    <td>{r.windowKey}</td>
                    <td>{r.status}</td>
                    <td><PercentText value={r.computed} /></td>
                    <td><PercentText value={r.reported} /></td>
                    <td>{r.reportedInterval !== undefined
                      ? `[${formatScaledPercent(r.reportedInterval.lower.value)}, ${formatScaledPercent(r.reportedInterval.upperExclusive.value)})`
                      : "unknown"}</td>
                    <td>{r.delta !== undefined ? formatScaledPercent((r.delta as PercentDelta).value) : "unknown"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Show>
        </Show>
      </section>
    </>
  );
}

function boundaryText(boundary: TariffReportView["boundary"] | undefined): string {
  if (boundary === undefined) return "unknown";
  if (boundary.status === "resolved") {
    return `Resolved: ${boundary.date} (${boundary.provenance}${boundary.precision === "date" ? ", date only" : ""})`;
  }
  return `Unknown: ${boundary.reason}`;
}

function ProjectionText(props: { readonly projection: TariffReportView["projection"] }) {
  const p = props.projection;
  return p.status === "selected"
    ? <span>Selected fact <code>{p.factId}</code> ({p.basis})</span>
    : <span>Unknown: {p.reason}</span>;
}

function TariffReportViewSection(props: { readonly section: Section<TariffReportView> }) {
  const data = () => props.section.data;
  return (
    <section aria-label="Tariff report">
      <h3>Tariff report</h3>
      <EnvelopeMessages env={props.section} />
      <Show when={data() !== undefined}>
        <dl>
          <dt>As of</dt>
          <dd><TimeText ms={data()?.asOfMs ?? 0} /></dd>
          <dt>Clock</dt>
          <dd>{data()?.clock}</dd>
          <dt>Boundary</dt>
          <dd>{boundaryText(data()?.boundary)}</dd>
          <dt>Projection</dt>
          <dd>
            <Show when={data()?.projection !== undefined}>
              <ProjectionText projection={data()?.projection as TariffReportView["projection"]} />
            </Show>
          </dd>
        </dl>
      </Show>
    </section>
  );
}

function SpendDetailView(props: { readonly section: Section<SpendDetailData> }) {
  const data = () => props.section.data;
  const fact = () => {
    const d = data();
    return d?.section === "fact" ? d : undefined;
  };
  return (
    <>
      <EnvelopeMessages env={props.section} />
      <Show when={data() !== undefined}>
        <Show when={data()?.section === "fact"} fallback={
          <section aria-label="Unpriced revision">
            <Breadcrumbs trail={[
              { label: "Spend", href: buildHash(["spend"]) },
              { label: "Unpriced revision" },
            ]} />
            <h2>Unpriced revision</h2>
            <dl>
              <dt>Revision</dt><dd><code>{data()?.revisionId}</code></dd>
              <dt>Provider</dt><dd>{data()?.provider ?? "unknown"}</dd>
              <dt>Model</dt><dd>{data()?.model ?? "unknown"}</dd>
              <dt>Variant</dt><dd>{data()?.variant ?? "unknown"}</dd>
              <dt>State</dt><dd>unpriced (no priced fact)</dd>
            </dl>
            <Show when={data()?.tariffReport} keyed>
              {(t: Section<TariffReportView>) => <TariffReportViewSection section={t} />}
            </Show>
          </section>
        }>
          <section aria-label="Fact detail">
            <Breadcrumbs trail={[
              { label: "Spend", href: buildHash(["spend"]) },
              { label: "Fact detail" },
            ]} />
            <h2>Fact detail</h2>
            <dl>
              <dt>Fact</dt><dd><code>{fact()?.factId}</code></dd>
              <dt>Revision</dt><dd><code>{data()?.revisionId}</code></dd>
              <dt>Provider</dt><dd>{data()?.provider ?? "unknown"}</dd>
              <dt>Model</dt>
              <dd>
                {data()?.model ?? "unknown"}{" "}
                <ModelCardLink provider={data()?.provider} model={data()?.model} />
              </dd>
              <dt>Variant</dt><dd>{data()?.variant ?? "unknown"}</dd>
              <dt>Pricing basis</dt><dd>{fact()?.pricingBasis}</dd>
              <dt>Completeness</dt><dd>{fact()?.completeness}</dd>
              <dt>Provenance</dt>
              <dd><ProvenanceSummary provenance={props.section.provenance} /></dd>
            </dl>
            <Show when={fact()?.knownSubtotal !== undefined}>
              <p>Known subtotal: <ExactAmount amount={fact()?.knownSubtotal} /> exact scaled USD (partial fact; not a total)</p>
            </Show>
            <Show when={(fact()?.unknownDimensions ?? []).length > 0}>
              <p>Unknown dimensions: {(fact()?.unknownDimensions ?? []).join(", ")}</p>
            </Show>
            <table>
              <caption>Priced lines</caption>
              <thead>
                <tr>
                  <th scope="col">Kind</th>
                  <th scope="col">Unit</th>
                  <th scope="col">Count</th>
                  <th scope="col">Rate (USD micros per million)</th>
                  <th scope="col">Amount (exact scaled USD)</th>
                </tr>
              </thead>
              <tbody>
                {(fact()?.lines ?? []).map((l) => (
                  <tr>
                    <td>{l.kind}</td>
                    <td>{l.quantityUnit}</td>
                    <td>{l.count}</td>
                    <td>{l.rate !== undefined ? <code>{`${l.rate.value} per ${l.rate.perUnit}`}</code> : "unknown"}</td>
                    <td><ExactAmount amount={l.amount} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Show when={data()?.tariffReport} keyed>
              {(t: Section<TariffReportView>) => <TariffReportViewSection section={t} />}
            </Show>
            <Show when={fact()?.auditCommand !== undefined}>
              <p>
                {"Audit command: "}
                <code>{fact()?.auditCommand}</code>{" "}
                <button type="button" onClick={() => {
                  void navigator.clipboard?.writeText(String(fact()?.auditCommand)).catch(() => undefined);
                }}>Copy audit command</button>
              </p>
            </Show>
          </section>
        </Show>
      </Show>
    </>
  );
}

function isoToLocalInput(value: string | undefined): string {
  return value === undefined ? "" : isoToWallInput(value);
}

function localInputToIso(value: string): string {
  return wallTimeToIso(value, localOffsetEastMinutes(value));
}

function SpendFilters(props: { readonly route: ParsedRoute }) {
  const q = props.route.query;
  const [from, setFrom] = createSignal(isoToLocalInput(q["from"]));
  const [to, setTo] = createSignal(isoToLocalInput(q["to"]));
  const [provider, setProvider] = createSignal(q["provider"] ?? "");
  const [model, setModel] = createSignal(q["model"] ?? "");
  const [device, setDevice] = createSignal(q["device"] ?? "");
  const [basis, setBasis] = createSignal(q["basis"] ?? "");
  return (
    <form
      class="filters"
      onSubmit={(ev: SubmitEvent) => {
        ev.preventDefault();
        const params: Record<string, string> = {};
        if (from() !== "") params["from"] = localInputToIso(from());
        if (to() !== "") params["to"] = localInputToIso(to());
        if (provider().trim() !== "") params["provider"] = provider().trim();
        if (model().trim() !== "") params["model"] = model().trim();
        if (device().trim() !== "") params["device"] = device().trim();
        if (basis() !== "") params["basis"] = basis();
        window.location.hash = buildHash(["spend"], params);
      }}
    >
      <label for="spend-from">From (message time, local)
        <input id="spend-from" type="datetime-local" value={from()} onInput={(ev) => setFrom((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-to">To (message time, local)
        <input id="spend-to" type="datetime-local" value={to()} onInput={(ev) => setTo((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-provider">Provider
        <input id="spend-provider" type="text" value={provider()} onInput={(ev) => setProvider((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-model">Model
        <input id="spend-model" type="text" value={model()} onInput={(ev) => setModel((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-device">Device
        <input id="spend-device" type="text" value={device()} onInput={(ev) => setDevice((ev.target as HTMLInputElement).value)} />
      </label>
      <label for="spend-basis">Pricing basis
        <select id="spend-basis" value={basis()} onChange={(ev) => setBasis((ev.target as HTMLSelectElement).value)}>
          <option value="">Any</option>
          <option value="at_time">at_time</option>
          <option value="retroactive_estimate">retroactive_estimate</option>
          <option value="fallback_assumption">fallback_assumption</option>
          <option value="no_usage">no_usage</option>
        </select>
      </label>
      <button type="submit">Apply filters</button>
    </form>
  );
}

function SpendView(props: {
  readonly route: ParsedRoute;
  readonly env: ViewEnvelope<SpendResponseData>;
}) {
  const data = () => props.env.data;
  const list = (): Section<SpendListData> | undefined => {
    const d = data();
    return d !== undefined && "list" in d ? d.list : undefined;
  };
  const detail = (): Section<SpendDetailData> | undefined => {
    const d = data();
    return d !== undefined && "detail" in d ? d.detail : undefined;
  };
  return (
    <>
      <EnvelopeMessages env={props.env} />
      <Show when={props.route.query["section"] !== undefined} fallback={
        <>
          <SpendFilters route={props.route} />
          <Show when={list()?.data !== undefined} fallback={<EnvelopeMessages env={list() ?? props.env} />}>
            <EnvelopeMessages env={list() as EnvelopeLike} />
            <p>
              {"Period (message time): "}
              {list()?.data?.period.fromMs !== undefined ? <TimeText ms={list()?.data?.period.fromMs as number} /> : "all history"}
              {" – "}
              <TimeText ms={list()?.data?.period.toMs ?? 0} />
            </p>
            <Show when={list()?.data?.knownSubtotal !== undefined}>
              <p>
                Known subtotal: <ExactAmount amount={list()?.data?.knownSubtotal} /> exact scaled USD
                {list()?.completeness === "partial" ? " (partial facts included as known lines only; not a total)" : ""}
                {" — provenance: "}
                <ProvenanceSummary provenance={list()?.provenance} />
              </p>
            </Show>
            <Show when={(list()?.data?.groups ?? []).length > 0} fallback={
              <div class="state-box"><p>No priced usage yet.</p><CliCommandsHint /></div>
            }>
              <table>
                <caption>Spend groups</caption>
                <thead>
                  <tr>
                    <th scope="col">Group</th>
                    <th scope="col">Key</th>
                    <th scope="col">Amount (exact scaled USD)</th>
                    <th scope="col">Facts</th>
                    <th scope="col">Completeness</th>
                    <th scope="col">Provenance</th>
                  </tr>
                </thead>
                <tbody>
                  {(list()?.data?.groups ?? []).map((g) => (
                    <tr>
                      <td>{g.groupBy}</td>
                      <td>{g.key}</td>
                      <td><ExactAmount amount={g.amount} /></td>
                      <td>{g.facts}</td>
                      <td>{g.completeness}</td>
                      <td>
                        <ProvenanceSummary provenance={g.provenance} />
                        <FactLinks factIds={g.provenance.factIds} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
            <Show when={(list()?.data?.models ?? []).length > 0}>
              <table>
                <caption>Spend by model</caption>
                <thead>
                  <tr>
                    <th scope="col">Provider</th>
                    <th scope="col">Model</th>
                    <th scope="col">Amount (exact scaled USD)</th>
                    <th scope="col">Quota share</th>
                  </tr>
                </thead>
                <tbody>
                  {(list()?.data?.models ?? []).map((m) => (
                    <tr>
                      <td>{m.provider}</td>
                      <td>
                        <a href={buildHash(["models", m.provider, m.model])}>{m.model}</a>
                      </td>
                      <td><ExactAmount amount={m.amount} /></td>
                      <td><PercentText value={m.share} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Show>
          </Show>
        </>
      }>
        <Show when={detail()} keyed fallback={<EnvelopeMessages env={props.env} />}>
          {(d: Section<SpendDetailData>) => <SpendDetailView section={d} />}
        </Show>
      </Show>
    </>
  );
}

function RouteView(props: { readonly route: ParsedRoute }) {
  // Specialized views (status/quota/spend) render their sections;
  // routes whose forms arrive in later slices show the envelope's
  // honest error/unknown state and nothing more.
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
        const rawEnv = (state() as { env: ViewEnvelope<unknown> }).env;
        const env = rawEnv as unknown as EnvelopeLike;
        if (props.route.name === "quota") {
          return <QuotaView env={rawEnv as ViewEnvelope<QuotaData>} />;
        }
        if (props.route.name === "spend") {
          return <SpendView route={props.route} env={rawEnv as ViewEnvelope<SpendResponseData>} />;
        }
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
