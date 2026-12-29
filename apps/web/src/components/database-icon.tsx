import { POSTGRES_MARK } from "@dougbot/client/lib/databases";

/** Postgres mark in the connectors' own tile shape. */
export function DatabaseIcon({ size = "md" }: { size?: "md" | "lg" }) {
  return (
    <span
      className={`connector-icon${size === "lg" ? " connector-icon--lg" : ""} connector-icon--brand`}
      aria-hidden="true"
    >
      <img className="connector-icon__img" src={POSTGRES_MARK} alt="" />
    </span>
  );
}
