declare namespace Cloudflare {
  interface Env {
    MAIN_MIGRATIONS: import("cloudflare:test").D1Migration[];
    JOURNAL_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
declare module "*.sql?raw" {
  const text: string;
  export default text;
}
