// Which twg commands only read Jira (Clearsky runs those at once, lib/broker.mjs), by their
// arguments, never by parsing shell text. Shared by the shim here, the twg wrapper outside the
// sandbox (scripts/twg-bin) and Clearsky.

// The command's words before its first flag: `jira workitem comment create`.
function twgWords(argv) {
  const i = argv.findIndex((a) => a.startsWith('-'));
  return i < 0 ? argv : argv.slice(0, i);
}

// Words that change something. `transition` lists the moves when it has no --transition-id, and
// moves the ticket when it has one.
// Only prints help, changes nothing: `… --help`, `… -h`, `twg help …`, `twg jira help …`. A
// --help right after a flag that may take a value (`--summary --help`) could be that value, so
// it doesn't count.
function twgHelp(argv) {
  const w = twgWords(argv), h = w.indexOf('help');
  if (h >= 0 && !w.slice(0, h).some((x) => WRITE.test(x))) return true; // not `delete help` (a key)
  return argv.some((a, i) => /^(--help|-h)$/.test(a) && (i === 0 || !/^-[^=]*$/.test(argv[i - 1]) || /^(--help|-h)$/.test(argv[i - 1])));
}

const READ = /^(list|get|view|show|types|search)$/;
const NOUN = /^(link|watch|vote|attach)$/;
const WRITE = /^(create|update|edit|delete|remove|add|set|assign|unassign|link|unlink|watch|unwatch|move|archive|restore|trash|publish|copy|clone|rank|bulk-edit|import|upload|vote|unvote|attach|log)$/;
function twgWrites(argv) {
  if (twgHelp(argv)) return false;
  const w = twgWords(argv);
  // A noun that looks like a verb, then a reading verb: `jira workitem link list|get|types`.
  if (w.length > 1 && READ.test(w[w.length - 1]) && NOUN.test(w[w.length - 2])) return false;
  if (w.includes('transition')) return argv.some((a) => a === '--transition-id' || a.startsWith('--transition-id='));
  return w.some((x) => WRITE.test(x));
}

// twg is more than Jira: Confluence, Bitbucket, people search, admin. The door is for Jira (and
// twg's own help and version), nothing else.
function twgJira(argv) {
  if (!argv.length || argv.every((a) => /^(--help|-h|--version|-v)$/.test(a))) return true;
  if (argv[0] === 'help') return !argv.slice(1).some((a) => /^(setup|login|logout|upgrade|upkeep|auth|admin)$/.test(a)) || argv[1] === 'describe';
  return argv[0] === 'jira';
}

// The files a twg command reads on this machine (--body-file, --description-file,
// --fields-json-input…): Clearsky runs twg outside the sandbox, so these must be the chat's own.
function twgFiles(argv) {
  const out = [];
  argv.forEach((a, i) => {
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (!/^--[\w-]*(file|input)$/.test(flag)) return;
    const v = eq > 0 ? a.slice(eq + 1) : argv[i + 1];
    if (typeof v === 'string' && v && v !== '-') out.push(v);
  });
  return out;
}

module.exports = { twgWords, twgHelp, twgWrites, twgJira, twgFiles };
