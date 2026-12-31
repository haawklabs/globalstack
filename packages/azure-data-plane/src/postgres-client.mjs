let postgresModule;

export function loadPostgres() {
  return postgresModule ??= import('pg');
}
