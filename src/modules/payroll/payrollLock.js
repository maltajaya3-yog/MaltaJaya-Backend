// Absensi dan finalisasi payroll harus membaca serta menulis secara bergantian.
export function lockPayrollInputs(client) {
  return client.query("SELECT pg_advisory_xact_lock(hashtextextended('payroll-inputs', 0))");
}
