import { pool } from "../db/pool";
import { runIntegrityChecks } from "../modules/reconciliation/ledger.integrity";

const LABELS = { ok: "OK     ", warning: "WARNING", failed: "FAILED " } as const;

async function main() {
  const report = await runIntegrityChecks();

  console.log("PayFlow ledger integrity check");
  console.log(`${report.checkedAt} (${report.durationMs} ms)\n`);

  for (const check of report.checks) {
    const found = check.problems ? ` [${check.problems} found]` : "";
    console.log(`  ${LABELS[check.status]} ${check.name.padEnd(38)} ${check.description}${found}`);
    for (const sample of check.samples.slice(0, 3)) {
      console.log(`           e.g. ${JSON.stringify(sample)}`);
    }
  }

  const { passed, failed, warnings } = report.summary;
  console.log(
    `\n${report.ok ? "ALL CHECKS PASSED" : "INTEGRITY PROBLEMS FOUND"}: ` +
      `${passed} passed, ${failed} failed, ${warnings} warnings`
  );

  await pool.end();
  process.exit(report.ok ? 0 : 1); // a non-zero exit code lets scripts and CI notice a failure
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});