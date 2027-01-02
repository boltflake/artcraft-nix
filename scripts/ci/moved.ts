// Check whether the ref this run is testing has moved past its base commit
// (narrow-plan and reconcile), as in t3code-nix's moved.ts.
//
//   node moved.ts BASE              prints moved=true|false
//   node moved.ts BASE OBS_FILE     also re-dispatches update.yml when moved
//                                   and writes {observations, dryRun} to OBS_FILE
//
// When a human lands a fix while a failing update run is in flight, the run
// skips narrowing on the old commit and starts a retry on the new head (up to
// MAX_ATTEMPTS in a row, shared with publish.ts). Its `main-moved` observation
// makes issues.ts (precedence) drop the run's verdicts about the old base.
//
// Environment: GH_TOKEN, GITHUB_REF, ATTEMPT, DRY_RUN, STUDIO_HOSTS, MOVED
// (`true` when an earlier job of this run saw it move: a failed look can't
// undo that).
import { writeJson } from "../lib/util.ts";
import { obs, type Observation } from "../update.ts";
import { client, type Client } from "./gh.ts";

/** At most this many runs in a row (the first and two re-dispatches). */
export const MAX_ATTEMPTS = 3;

const refOf = (env: NodeJS.ProcessEnv) => env.GITHUB_REF || "refs/heads/main";
const branchOf = (env: NodeJS.ProcessEnv) => refOf(env).replace(/^refs\/heads\//, "");

/** Whether the run's target ref now points past `base`. A transient API error
 * or missing ref warns and returns false, so the run continues normally. */
export async function hasMoved(base: string, gh: Pick<Client, "refs">, env: NodeJS.ProcessEnv = process.env,
  warn = console.warn): Promise<boolean> {
  if (env.MOVED === "true") return true;
  const ref = refOf(env);
  try {
    const head = (await gh.refs(ref.replace(/^refs\//, "")))[ref];
    if (head) return head !== base;
    warn(`::warning::moved: couldn't find ${ref}; continuing`);
  } catch (e: any) {
    warn(`::warning::moved: couldn't check ${ref}: ${e?.message ?? e}; continuing`);
  }
  return false;
}

/** Main moved under this run: say so (`main-moved`, whatever else happens, so
 * its evidence about the old tree is dropped) and re-dispatch update.yml, up
 * to MAX_ATTEMPTS runs in a row. Shared by publish.ts and reconcile's check.
 * A dispatch that fails is an update-failed; the hourly backstop runs the
 * update again. */
export async function restart(gh: Pick<Client, "dispatch">, env: NodeJS.ProcessEnv, why: string): Promise<Observation[]> {
  const moved = obs("main-moved", null, null, why);
  const attempt = Number(env.ATTEMPT || 0);
  // A count that isn't a number (dispatched by hand) stops here too.
  if (!(attempt + 1 < MAX_ATTEMPTS)) {
    return [moved, obs("update-failed", null, null, `main kept moving during ${MAX_ATTEMPTS} runs in a row; giving up until the next trigger`)];
  }
  const inputs: Record<string, string> = { attempt: String(attempt + 1) };
  if (env.DRY_RUN === "true") inputs.dry_run = "true";
  if (env.STUDIO_HOSTS === "true") inputs.studio_hosts = "true";
  try {
    await gh.dispatch("update.yml", branchOf(env), inputs);
  } catch (e: any) {
    return [moved, obs("update-failed", null, null, `${why}, and re-dispatching failed: ${e?.message ?? e}`)];
  }
  return [moved, obs("redispatched", null, null, `${why}; attempt ${attempt + 1}`)];
}

if (import.meta.main) {
  const [base, obsFile] = process.argv.slice(2);
  if (!base) {
    console.error("usage: moved.ts BASE [OBS_FILE]");
    process.exit(2);
  }
  const gh = client();
  const moved = await hasMoved(base, gh);
  console.log(`moved=${moved}`);
  if (obsFile) writeJson(obsFile, { observations: moved ? await restart(gh, process.env, "main moved during the run") : [], dryRun: gh.actions ?? null });
}
