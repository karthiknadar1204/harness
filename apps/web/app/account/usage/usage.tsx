"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import {
  usageFilterSchema,
  usageParams,
  usagePurposeSchema,
  usageRange,
  usageReportSchema,
  type UsageFilter,
  type UsageReport,
} from "@repo/contracts/usage";
import { DataStatus, useAccountData } from "../_components/account-data";
import account from "../account.module.css";
import { UsageDetails } from "./usage-details";
import styles from "./usage.module.css";

function Filters({
  report,
  filter,
}: {
  report: UsageReport;
  filter: UsageFilter;
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const models = new Set<string>(report.models);
  if (filter.model) models.add(filter.model);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries = new FormData(event.currentTarget);
    const selected = usageFilterSchema.safeParse(
      Object.fromEntries([...entries].filter(([, value]) => value !== "")),
    );
    if (!selected.success)
      return setError("Check your dates, model and purpose.");
    try {
      usageRange(selected.data, new Date());
    } catch {
      return setError("Select between 1 and 366 consecutive UTC days.");
    }
    setError("");
    router.push("/account/usage?" + usageParams(selected.data), {
      scroll: false,
    });
  }

  function reset() {
    setError("");
    router.push("/account/usage", { scroll: false });
  }

  return (
    <form className={styles.filters} onSubmit={apply} onReset={reset}>
      <label>
        From
        <input
          name="from"
          type="date"
          required
          defaultValue={report.from}
          min="1970-01-01"
        />
      </label>
      <label>
        To
        <input
          name="to"
          type="date"
          required
          defaultValue={report.to}
          min="1970-01-01"
        />
      </label>
      <label>
        Model
        <select name="model" defaultValue={filter.model ?? ""}>
          <option value="">All models</option>
          {[...models].map((model) => (
            <option key={model}>{model}</option>
          ))}
        </select>
      </label>
      <label>
        Purpose
        <select name="purpose" defaultValue={filter.purpose ?? ""}>
          <option value="">All purposes</option>
          {usagePurposeSchema.options.map((purpose) => (
            <option key={purpose} value={purpose}>
              {purpose}
            </option>
          ))}
        </select>
      </label>
      <div>
        <button type="submit">Apply</button>
        <button type="reset" className={account.linkButton}>
          Reset
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function Usage({ filter }: { filter: UsageFilter }) {
  const query = usageParams(filter).toString();
  const { state, refresh } = useAccountData(
    query ? "/v1/usage/report?" + query : "/v1/usage/report",
    usageReportSchema,
  );
  return (
    <>
      <div className={account.pageHead}>
        <div>
          <h1>Account usage</h1>
          <p>
            Managed requests in UTC. Run <code>/usage</code> in the CLI for
            local and personal-key estimates.
          </p>
        </div>
        {state.status === "ready" && (
          <button className="secondary" onClick={refresh}>
            Refresh
          </button>
        )}
      </div>
      {state.status === "ready" ? (
        <>
          <Filters key={query} filter={filter} report={state.data} />
          <UsageDetails report={state.data} />
        </>
      ) : (
        <DataStatus status={state.status} refresh={refresh} />
      )}
    </>
  );
}
