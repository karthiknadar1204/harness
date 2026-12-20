import Link from "next/link";
import { usageFilterSchema, usageRange } from "@repo/contracts/usage";
import { AccountPanel } from "../../_components/account-panel";
import account from "../account.module.css";
import { Usage } from "./usage";

export const metadata = { title: "Account usage" };

function readFilter(query: unknown) {
  const parsed = usageFilterSchema.safeParse(query);
  if (!parsed.success) return null;
  try {
    usageRange(parsed.data, new Date());
    return parsed.data;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export default async function UsagePage({
  searchParams,
}: PageProps<"/account/usage">) {
  const { error, ...query } = await searchParams;
  const filter = readFilter(query);
  return (
    <AccountPanel kind="account" section="usage" failed={Boolean(error)}>
      {filter ? (
        <Usage filter={filter} />
      ) : (
        <div className={account.notice}>
          <p role="alert">
            Invalid filters. Select a model, purpose and up to 366 consecutive
            UTC days.
          </p>
          <Link href="/account/usage">Reset filters</Link>
        </div>
      )}
    </AccountPanel>
  );
}
