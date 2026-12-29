// The one log record shape: fixed keys, ids, environment, and error normalization (stack,
// error_class, fingerprint). Pure: no I/O and no timers. The service and the CLI import this
// module, and bin/collie-sync copies it into every mod beside lib/log.js.
//
// Fingerprints are computed once, at the record site: error class + top normalized frames + the
// source (component), with numbers, paths and ids stripped so repeats collapse. Plain records get
// a fingerprint of event + source.

export const LOG_LEVELS = ["debug", "info", "warn", "error", "fatal"];
export const ID_KEYS = ["space", "task_ref", "decision_ref", "receipt_ref", "turn_id", "machine"];

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HEX_ID_RE = /0x[0-9a-f]+|\b[0-9a-f]{16,}\b/gi;
const LONG_NUMBER_RE = /\b\d{5,}\b/g;
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/** Strip terminal control sequences from text bound for a record. */
export function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_RE, "");
}

function fnv32(text, seed) {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** A deterministic 64-bit fingerprint in 16 hex digits, without BigInt or crypto. */
export function hashHex(text) {
  const value = String(text);
  const left = fnv32(value, 0x811c9dc5).toString(16).padStart(8, "0");
  const right = fnv32(value, 0x9e3779b9).toString(16).padStart(8, "0");
  return left + right;
}

function homeIndex(parts) {
  const first = (parts[0] ?? "").toLowerCase();
  if (first === "users" || first === "home") return 0;
  if (first === "var" && parts.length > 2 && (parts[1] ?? "").toLowerCase() === "home") return 1;
  return -1;
}

/** Last two path segments after the home directory, so user names never reach a record. */
export function shortPath(raw) {
  const clean = stripAnsi(raw).replace(/^file:\/\//i, "").replace(/[?#].*$/, "");
  let parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length && /^[A-Za-z]:$/.test(parts[0])) parts = parts.slice(1);
  const absolute = /^[\\/]/.test(clean) || /^[A-Za-z]:[\\/]/.test(clean);
  const home = absolute ? homeIndex(parts) : -1;
  if (home >= 0 && home + 1 < parts.length) {
    const rest = parts.slice(home + 2);
    if (!rest.length) return "~";
    parts = rest;
  } else if (parts[0] === "~") {
    parts = parts.slice(1);
    if (!parts.length) return "~";
  }
  return parts.slice(-2).join("/");
}

const HOME_START_RE = /(?:file:\/\/)?(?:[A-Za-z]:)?[\\/](?:var[\\/])?(?:users|home)[\\/]/gi;
const HOME_DELIM_RE = /[\n'"`()\[\]{}<>,;:]/;

const HOME_PATH_START_RE = /^(?:file:\/\/|[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$))/;
const HOME_PROSE_RE = /^(?:a|about|after|again|all|also|an|and|are|as|at|be|because|been|before|being|but|by|can|cannot|close|copy|could|create|delete|denied|did|do|does|done|down|during|error|errors|failed|failure|file|files|folder|for|from|gone|had|has|have|in|into|invalid|is|it|its|load|loading|missing|move|not|of|off|on|open|opened|or|our|out|over|parse|path|paths|permission|read|remove|rename|save|sync|the|their|them|then|there|these|they|this|those|through|to|under|unexpected|unknown|until|up|was|we|were|what|when|where|which|while|who|why|with|would|write|you|your)$/i;
const HOME_SLASH_PROSE_RE = /^(?:a|an|and|as|at|by|for|from|in|is|of|on|or|the|to|with)$/i;
const HOME_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}._'’-]*$/u;
const HOME_DOTTED_PATH_RE = /[\\/][^\\/\s]*\.[\p{L}\p{N}_]+/u;
const HOME_FILENAME_RE = /\.(?:[cm]?[jt]sx?|jsonc?|jsonl?|md|markdown|mdx|txt|text|log|rtf|ya?ml|toml|ini|cfg|conf|config|properties|env|local|example|sample|template|css|scss|sass|less|styl|html?|xhtml|xml|xsl|xslt|svg|vue|svelte|astro|hbs|ejs|pug|jade|twig|liquid|njk|png|jpe?g|gif|webp|avif|ico|bmp|tiff?|psd|heic|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|lz4|zst|mp3|mp4|m4a|wav|flac|ogg|mov|avi|mkv|webm|ogv|sh|bash|zsh|fish|bat|cmd|ps1|py|rb|pl|php|go|rs|java|kt|kts|scala|groovy|swift|cc|cpp|cxx|hpp|hxx|cs|fs|vb|lua|jl|dart|ex|exs|erl|hs|clj|cljs|elm|nim|zig|sql|graphql|gql|prisma|proto|thrift|db|sqlite3?|mdb|dump|bak|backup|old|orig|tmp|temp|swp|swo|lock|sum|mod|wasm|wat|node|exe|dll|dylib|class|jar|war|apk|ipa|dmg|iso|img|bin|dat|app|map|out|err|pid|sock|shm|plist|ipynb|csv|tsv|parquet|avro|orc|ndjson|pem|crt|cer|key|pub|asc|gpg|sig|p12|pfx|jks|patch|diff|tex|latex|ltx|bib|bst|cls|sty|rst|rest|adoc|asciidoc|org|wiki|nix|tf|tfvars|hcl|nomad|tsbuildinfo|data|arff|arrow|feather|rds|rdata|mat|h5|hdf5|npz|npy|pkl|pickle|joblib|onnx|pt|pth|ckpt|safetensors|gguf|bzl|bazel|cmake|gradle|sbt|nuspec|csproj|vbproj|fsproj|sln|props|targets|xaml|razor|cshtml|vbhtml|jsp|asp|aspx|erb|haml|slim|mustache|com|net)$/i;
const HOME_SURNAME_TAIL_STOP_RE = /^timeout$/;
const HOME_SURNAME_PARTICLE_RE = /^(?:al|bin|da|de|del|den|der|di|du|el|ibn|la|le|o|st|van|von)$/i;
const HOME_SURNAME_TAIL_EXT_RE = /^app$/i;
const HOME_SURNAME_SUFFIX_RE = /^(?:jr|sr|i{1,3}|iv)$/i;
const HOME_ERROR_CODE_RE = /^(?:ABORT_ERR|E2BIG|EACCES|EADDRINUSE|EADDRNOTAVAIL|EADV|EAFNOSUPPORT|EAGAIN|EAI_[A-Z0-9_]+|EALREADY|EAUTH|EBADARCH|EBADE|EBADEXEC|EBADF|EBADFD|EBADMACHO|EBADMSG|EBADR|EBADRPC|EBADRQC|EBADSLT|EBFONT|EBUSY|ECANCELED|ECHILD|ECHRNG|ECOMM|ECONNABORTED|ECONNREFUSED|ECONNRESET|EDEADLK|EDEADLOCK|EDESTADDRREQ|EDEVERR|EDOM|EDOTDOT|EDQUOT|EEXIST|EFAULT|EFBIG|EFTYPE|EHOSTDOWN|EHOSTUNREACH|EIDRM|EILSEQ|EINPROGRESS|EINTR|EINVAL|EIO|EISCONN|EISDIR|EISNAM|EKEYEXPIRED|EKEYREJECTED|EKEYREVOKED|EL2HLT|EL2NSYNC|EL3HLT|EL3RST|ELIBACC|ELIBBAD|ELIBEXEC|ELIBMAX|ELIBSCN|ELNRNG|ELOOP|EMEDIUMTYPE|EMFILE|EMLINK|EMSGSIZE|EMULTIHOP|ENAMETOOLONG|ENEEDAUTH|ENETDOWN|ENETRESET|ENETUNREACH|ENFILE|ENOANO|ENOATTR|ENOBUFS|ENODATA|ENODEV|ENOENT|ENOEXEC|ENOKEY|ENOLCK|ENOLINK|ENOMEDIUM|ENOMEM|ENOMSG|ENONET|ENOPKG|ENOPOLICY|ENOPROTOOPT|ENOSPC|ENOSR|ENOSTR|ENOSYS|ENOTBLK|ENOTCAPABLE|ENOTCONN|ENOTDIR|ENOTEMPTY|ENOTNAM|ENOTRECOVERABLE|ENOTSOCK|ENOTSUP|ENOTTY|ENOTUNIQ|ENOTFOUND|ENXIO|EWOULDBLOCK|EOF|EOPNOTSUPP|EOVERFLOW|EOWNERDEAD|EPERM|EPFNOSUPPORT|EPIPE|EPROCLIM|EPROCUNAVAIL|EPROGMISMATCH|EPROGUNAVAIL|EPROTO|EPROTONOSUPPORT|EPROTOTYPE|EPWROFF|EQFULL|ERANGE|EREMCHG|EREMOTE|EREMOTEIO|ERESTART|EROFS|ERPCMISMATCH|ERR_[A-Z0-9_]+|ESHLIBVERS|ESHUTDOWN|ESOCKTNOSUPPORT|ESPIPE|ESRCH|ESRMNT|ESTALE|ESTRPIPE|ETIME|ETIMEDOUT|ETOOMANYREFS|ETXTBSY|EUCLEAN|EUNATCH|EUSERS|EXDEV|EXFULL|OOM|SIGABRT|SIGALRM|SIGBUS|SIGCHLD|SIGCLD|SIGCONT|SIGEMT|SIGFPE|SIGHUP|SIGILL|SIGINFO|SIGINT|SIGIO|SIGIOT|SIGKILL|SIGLOST|SIGPIPE|SIGPOLL|SIGPROF|SIGPWR|SIGQUIT|SIGRTMAX|SIGRTMIN|SIGSEGV|SIGSTKFLT|SIGSTOP|SIGSYS|SIGTERM|SIGTRAP|SIGTSTP|SIGTTIN|SIGTTOU|SIGUNUSED|SIGURG|SIGUSR1|SIGUSR2|SIGVTALRM|SIGWINCH|SIGXCPU|SIGXFSZ|UNKNOWN)$/;

function isHomeNamePart(value) {
  const core = trailingTokenCore(value);
  if (!core || HOME_PATH_START_RE.test(core) || HOME_PROSE_RE.test(core) || /[=:]/.test(core)) return false;
  return HOME_NAME_RE.test(core);
}

function isDottedSurnameTail(value) {
  if (!HOME_FILENAME_RE.test(value)) return false;
  const parts = value.split(".");
  const ext = parts.pop();
  return HOME_SURNAME_PARTICLE_RE.test(parts[0])
    && (HOME_SURNAME_TAIL_EXT_RE.test(ext) || (/^\p{Lu}/u.test(ext) && /\p{Ll}/u.test(ext)));
}

function trailingTokenCore(value) {
  return value.replace(/(?:['’]s|[-_][\p{L}\p{N}]{1,2}|[^\p{L}\p{N}])+$/u, "");
}

function isTrailingDottedName(value) {
  const core = trailingTokenCore(value);
  if (isDottedSurnameTail(core)) return true;
  if (!core.includes(".") || HOME_FILENAME_RE.test(core)) return false;
  const parts = core.split(".");
  if (parts.length !== 2) return false;
  const [first, second] = parts;
  if (!/^\p{L}+$/u.test(first) || !/^\p{L}+$/u.test(second)) return false;
  return HOME_SURNAME_PARTICLE_RE.test(first) || HOME_SURNAME_SUFFIX_RE.test(second);
}

function isTrailingDiagnosticToken(value) {
  const core = trailingTokenCore(value);
  if (HOME_ERROR_CODE_RE.test(core) || HOME_SURNAME_TAIL_STOP_RE.test(core)) return true;
  return core.includes(".") && HOME_NAME_RE.test(core);
}

function isFilenameStop(tokens, index) {
  const token = tokens[index];
  const prev = tokens[index - 1];
  const prevProse = prev && HOME_PROSE_RE.test(prev.value) && /^\p{Lu}/u.test(prev.value);
  const prevDotted = prev && prev.value.includes(".");
  const core = trailingTokenCore(token.value);
  return Boolean((prevProse || prevDotted) && HOME_FILENAME_RE.test(core) && !isDottedSurnameTail(core));
}

function isNameWord(tokens, index, delimiterAfter, pathClosed) {
  const token = tokens[index];
  const prev = tokens[index - 1];
  const prevProse = prev && HOME_PROSE_RE.test(prev.value) && /^\p{Lu}/u.test(prev.value);
  if (prevProse && /^\p{N}/u.test(token.value)) return false;
  if (isFilenameStop(tokens, index)) return false;
  const core = trailingTokenCore(token.value);
  if (HOME_ERROR_CODE_RE.test(core) || HOME_SURNAME_TAIL_STOP_RE.test(core)) return false;
  if (isHomeNamePart(token.value)) return true;
  if (!HOME_PROSE_RE.test(core) || !/^\p{Lu}/u.test(core)) return false;
  if (prevProse) return false;
  const next = tokens[index + 1];
  if (!next) {
    if (!delimiterAfter || pathClosed) return true;
    return tokens.every((entry) => !/^\p{Ll}/u.test(entry.value));
  }
  if (isHomeNamePart(next.value) && /^\p{Lu}/u.test(next.value)) return true;
  return tokens.slice(0, index + 1).every((entry) => !/^\p{Ll}/u.test(entry.value));
}

function isTrailingNameToken(tokens, index, delimiterAfter, pathClosed) {
  const value = tokens[index]?.value;
  if (!value || HOME_PATH_START_RE.test(value) || /[\\/]/.test(value) || /[=:]/.test(value)) return false;
  const core = trailingTokenCore(value);
  if (HOME_SURNAME_TAIL_STOP_RE.test(core)) return false;
  if (HOME_ERROR_CODE_RE.test(core)) return false;
  if (isTrailingDottedName(value)) return true;
  if (HOME_FILENAME_RE.test(core)) return false;
  if (HOME_SURNAME_PARTICLE_RE.test(core) && /^\p{Ll}/u.test(core)) {
    return Boolean(tokens[index + 1]) && isTrailingNameToken(tokens, index + 1, delimiterAfter, pathClosed);
  }
  if (isHomeNamePart(value)) return /^\p{Lu}/u.test(core);
  if (!HOME_PROSE_RE.test(core) || !/^\p{Lu}/u.test(core)) return false;
  const next = tokens[index + 1];
  if (next) {
    if (HOME_PROSE_RE.test(trailingTokenCore(next.value)) && /^\p{Lu}/u.test(trailingTokenCore(next.value))) return false;
    return isTrailingNameToken(tokens, index + 1, delimiterAfter, pathClosed);
  }
  return !delimiterAfter || pathClosed;
}

function pathShapedToken(value) {
  const slashes = value.match(/[\\/]/g)?.length ?? 0;
  return slashes > 1 || /[\\/]$/.test(value) || HOME_DOTTED_PATH_RE.test(value);
}

function pathShapedAt(tokens, index) {
  if (pathShapedToken(tokens[index].value)) return true;
  for (let ahead = index + 1; ahead < tokens.length; ahead += 1) {
    const next = tokens[ahead];
    if (HOME_PATH_START_RE.test(next.value)) break;
    if (pathShapedToken(next.value)) return true;
    if (!isHomeNamePart(next.value)) break;
  }
  return false;
}

function closesWrappedPath(text, start, runEnd) {
  if (runEnd >= text.length) return false;
  const delimiter = text[runEnd];
  const before = text.slice(0, start).trimEnd();
  if (delimiter === "'" || delimiter === '"' || delimiter === "`") return before.endsWith(delimiter);
  if (delimiter === ")") return before.endsWith("(");
  if (delimiter === "]") return before.endsWith("[");
  if (delimiter === "}") return before.endsWith("{");
  if (delimiter === ">") return before.endsWith("<");
  return false;
}

/** Replace a home prefix (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`, case-insensitive)
 *  with `~` before tokenizing. A spaced name extends only over contiguous name-like words; an
 *  embedded slash ends the name at that slash, while prose and independent paths stop it. */
function maskHomePrefixes(text) {
  let out = "";
  let cursor = 0;
  const startRe = new RegExp(HOME_START_RE.source, "gi");
  let match;
  while ((match = startRe.exec(text))) {
    const start = match.index;
    const before = text.slice(0, start);
    if (/[A-Za-z0-9_]$/.test(before)) continue;
    if (!/^file:\/\//i.test(match[0]) && (/:\/$/.test(before) || /:\/\/$/.test(before))) continue;
    const pos = start + match[0].length;
    let runEnd = pos;
    while (runEnd < text.length) {
      const char = text[runEnd];
      if (HOME_DELIM_RE.test(char)) {
        const inWord = char === "'" && /[A-Za-z0-9]/.test(text[runEnd - 1] ?? "") && /[A-Za-z0-9]/.test(text[runEnd + 1] ?? "");
        if (!inWord) break;
      }
      runEnd += 1;
    }
    const tokens = [];
    let at = pos;
    while (at < runEnd) {
      while (at < runEnd && /[ \t]/.test(text[at])) at += 1;
      if (at >= runEnd) break;
      const tokenStart = at;
      while (at < runEnd && !/[ \t]/.test(text[at])) at += 1;
      tokens.push({ start: tokenStart, end: at, value: text.slice(tokenStart, at) });
    }
    let nameEnd = pos;
    if (tokens.length) {
      const first = tokens[0];
      const firstSlash = first.value.search(/[\\/]/);
      nameEnd = first.end;
      if (firstSlash >= 0) {
        nameEnd = first.start + firstSlash;
      } else {
        let contiguousEnd = 0;
        let attachedEnd = -1;
        let trailingNames = null;
        const delimiterAfter = runEnd < text.length;
        const pathClosed = closesWrappedPath(text, start, runEnd);
        for (let index = 1; index < tokens.length; index += 1) {
          const token = tokens[index];
          if (HOME_PATH_START_RE.test(token.value)) break;
          const slash = token.value.search(/[\\/]/);
          if (slash > 0) {
            const prefix = token.value.slice(0, slash);
            const proseStop = HOME_PROSE_RE.test(prefix) && HOME_SLASH_PROSE_RE.test(prefix);
            const suffix = token.value.slice(slash + 1).split(/[\\/]/)[0];
            const slashProse = proseStop && HOME_PROSE_RE.test(suffix);
            if (HOME_NAME_RE.test(prefix) && (!proseStop || (!slashProse && pathShapedAt(tokens, index)))) {
              attachedEnd = token.start + slash;
            }
            break;
          }
          if (slash === 0 || !isNameWord(tokens, index, delimiterAfter, pathClosed)) {
            if (slash !== 0 && (isFilenameStop(tokens, index) || isTrailingDiagnosticToken(token.value))) {
              const kept = [index];
              let last = index;
              for (let ahead = index + 1; ahead < tokens.length; ahead += 1) {
                const value = tokens[ahead].value;
                if (isTrailingNameToken(tokens, ahead, delimiterAfter, pathClosed)) {
                  last = ahead;
                  continue;
                }
                if (HOME_FILENAME_RE.test(value) && !isTrailingDottedName(value)
                  && !HOME_PATH_START_RE.test(value) && !/[\\/]/.test(value)) {
                  kept.push(ahead);
                  last = ahead;
                  continue;
                }
                if (isTrailingDiagnosticToken(value)) {
                  kept.push(ahead);
                  last = ahead;
                  continue;
                }
                break;
              }
              if (last > index) {
                trailingNames = {
                  firstFileEnd: token.end,
                  kept: kept.map((entry) => tokens[entry].value),
                  dropEnd: tokens[last].end,
                };
              }
            }
            break;
          }
          contiguousEnd = index;
        }
        if (attachedEnd >= 0) {
          nameEnd = attachedEnd;
        } else if (contiguousEnd > 0) {
          nameEnd = tokens[contiguousEnd].end;
        }
        if (trailingNames) {
          const rest = trailingNames.kept.slice(1).map((value) => ` ${value}`).join("");
          out += text.slice(cursor, start) + "~" + text.slice(nameEnd, trailingNames.firstFileEnd) + rest;
          cursor = trailingNames.dropEnd;
          startRe.lastIndex = Math.max(trailingNames.dropEnd, pos);
          continue;
        }
      }
    }
    out += text.slice(cursor, start) + "~";
    cursor = nameEnd;
    startRe.lastIndex = Math.max(nameEnd, pos);
  }
  return out + text.slice(cursor);
}

/** Index of an absolute path start inside a token (`/x`, `C:\x`, `file:///x`, `cwd=/x`, `open(/x)`),
 *  skipping URL schemes like `https://host/path`. -1 when the token has none. */
function pathStartIndex(token) {
  for (let index = 0; index < token.length; index += 1) {
    const rest = token.slice(index);
    if (/^file:\/\/(?:[A-Za-z]:[\\/]|[\\/])/i.test(rest)) return index;
    if (/^[A-Za-z]:[\\/]/.test(rest) && (index === 0 || !/[A-Za-z0-9_]$/.test(token.slice(0, index)))) return index;
    if (rest[0] === "~" && (rest.length === 1 || rest[1] === "/" || rest[1] === "\\")) {
      const before = token.slice(0, index);
      if (index === 0 || (!/[A-Za-z0-9_]$/.test(before) && !/[\\/]$/.test(before))) return index;
    }
    if (rest[0] === "\\" && rest[1] === "\\") {
      if (rest[2] !== undefined && rest[2] !== "\\" && rest[2] !== "/") {
        const before = token.slice(0, index);
        if (index === 0 || !/[A-Za-z0-9_]$/.test(before)) return index;
      }
      continue;
    }
    if (rest[0] !== "/" && rest[0] !== "\\") continue;
    if (rest[1] === "/" || rest[1] === "\\") continue;
    const before = token.slice(0, index);
    if (/[A-Za-z0-9_]$/.test(before)) continue;
    if (/[\\/]$/.test(before)) continue;
    if (/:\/$/.test(before)) continue;
    return index;
  }
  return -1;
}

const pathComplete = (text) => {
  const core = text.replace(/[)\],;'"]+$/, "");
  if (/[\\/]$/.test(core) || core === "~") return true;
  const last = core.split(/[\\/]/).pop() || "";
  return /\.[A-Za-z0-9_]+(?::\d+(?::\d+)?)?$/.test(last) || /:\d+(?::\d+)?$/.test(last);
};
const quotesOpen = (text) => ["\"", "'", "`"].some((quote) => (text.split(quote).length - 1) % 2 === 1);

/** Rewrite absolute paths inside free text, allowing spaces inside path segments: either the
 *  last two segments (stack lines) or only the file name (messages and fingerprints). */
function maskPaths(text, keepDir) {
  const replacePath = (raw) => {
    const match = /^([\s\S]*?)([)\],;'"]*)$/.exec(raw);
    const body = match[1];
    const tail = match[2];
    const short = shortPath(body);
    if (!short) return raw;
    return (keepDir ? short : (short.split("/").pop() || "file")) + tail;
  };
  const replaceRun = (body) => {
    const nextStart = (from) => {
      for (let pos = from; pos < body.length; pos += 1) {
        if (!/[,;()\[\]'"]/.test(body[pos])) continue;
        const rel = pathStartIndex(body.slice(pos + 1));
        if (rel >= 0) return pos + 1 + rel;
      }
      return -1;
    };
    let out = "";
    let cursor = 0;
    while (cursor < body.length) {
      const start = pathStartIndex(body.slice(cursor));
      if (start < 0) { out += body.slice(cursor); break; }
      const at = cursor + start;
      out += body.slice(cursor, at);
      const next = nextStart(at + 1);
      const end = next >= 0 ? next : body.length;
      out += replacePath(body.slice(at, end));
      cursor = end;
    }
    return out;
  };
  const parts = maskHomePrefixes(text).split(/(\s+)/);
  const result = [];
  for (let index = 0; index < parts.length; index += 1) {
    const token = parts[index];
    if (/^\s*$/.test(token)) { result.push(token); continue; }
    const start = pathStartIndex(token);
    if (start < 0) { result.push(token); continue; }
    const prefix = token.slice(0, start);
    let combined = token;
    while (!pathComplete(combined) || quotesOpen(combined)) {
      const sep = parts[index + 1];
      const next = parts[index + 2];
      if (!next) break;
      if (!quotesOpen(combined)) {
        if (pathStartIndex(next) >= 0 || !/(?:[\\/.]|:\d)/.test(next)) break;
      }
      combined += sep + next;
      index += 2;
    }
    result.push(prefix + replaceRun(combined.slice(start)));
  }
  return result.join("");
}

function normalizeLocation(location) {
  const loc = stripAnsi(location).trim();
  const suffix = /(:\d+(?::\d+)?)$/.exec(loc)?.[1] ?? "";
  const bare = suffix ? loc.slice(0, -suffix.length) : loc;
  const masked = maskHomePrefixes(bare);
  const start = pathStartIndex(masked);
  if (start === 0) {
    const short = shortPath(masked);
    if (short) return short + suffix;
  } else if (start > 0) {
    return maskPaths(masked, false) + suffix;
  }
  return masked + suffix;
}

function normalizeStackLine(line) {
  const text = line.replace(/\s+$/, "");
  const trimmed = text.trim();
  let out;
  if (trimmed.startsWith("at ")) {
    if (trimmed.endsWith(")") && trimmed.lastIndexOf(" (") > 2) {
      const split = trimmed.lastIndexOf(" (");
      out = `${trimmed.slice(0, split)} (${normalizeLocation(trimmed.slice(split + 2, -1))})`;
    } else {
      const match = /^at\s+(?:(async|new)\s+)?(.*)$/.exec(trimmed);
      out = match ? `at ${match[1] ? `${match[1]} ` : ""}${normalizeLocation(match[2])}` : normalizeLocation(trimmed);
    }
  } else {
    out = maskPaths(trimmed, true);
  }
  return out.replace(UUID_RE, "<id>").replace(HEX_ID_RE, "<id>").replace(LONG_NUMBER_RE, "<id>")
    .replace(/[ \t]+/g, " ").trim();
}

export function errorClassOf(error) {
  if (error && typeof error === "object") {
    if (typeof error.name === "string" && error.name.trim()) return stripAnsi(error.name).trim();
    const constructorName = error.constructor && error.constructor.name;
    if (typeof constructorName === "string" && constructorName && constructorName !== "Object") return stripAnsi(constructorName);
  }
  return "Error";
}

/** Normalize a stack or error text into one field: short paths, masked ids, capped size. */
export function normalizeStack(stack) {
  const raw = stripAnsi(stack).replace(/\r\n?/g, "\n").trim();
  if (!raw) return "";
  return raw.split("\n").slice(0, 40).map(normalizeStackLine).join("\n").slice(0, 4000);
}

/** Message with paths, ids and numbers masked: used when an error has no usable stack. */
export function normalizeMessage(message) {
  let text = stripAnsi(message).replace(/\r\n?/g, " ").replace(/\s+/g, " ").trim();
  text = maskPaths(text, false);
  text = text.replace(UUID_RE, "<id>").replace(HEX_ID_RE, "<id>").replace(LONG_NUMBER_RE, "<id>");
  return text.replace(/\d+/g, "#").slice(0, 240);
}

/** The top frames as `function@file`, with paths, line numbers, ids and digits removed. */
export function stackFrames(stack) {
  const lines = stripAnsi(stack).replace(/\r\n?/g, "\n").split("\n");
  const frames = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith("at ")) continue;
    let body = text.slice(3).trim();
    let fn = "";
    let location = body;
    if (body.endsWith(")") && body.lastIndexOf(" (") >= 0) {
      const split = body.lastIndexOf(" (");
      fn = body.slice(0, split).trim();
      location = body.slice(split + 2, -1).trim();
    }
    location = location.replace(/:\d+:\d+$/, "").replace(/:\d+$/, "");
    const short = shortPath(maskHomePrefixes(location.trim()));
    const base = short.split("/").pop() || short;
    const cleanFn = fn.replace(/^(?:async|new)\s+/, "")
      .replace(UUID_RE, "#").replace(HEX_ID_RE, "#").replace(/\d+/g, "#")
      .replace(/[<>\s]+/g, "").trim();
    const cleanBase = base.replace(UUID_RE, "#").replace(HEX_ID_RE, "#").replace(/\d+/g, "#");
    frames.push(cleanFn ? `${cleanFn}@${cleanBase}` : cleanBase);
    if (frames.length >= 3) break;
  }
  return frames;
}

export function normalizeError(error) {
  let errorClass = "Error";
  let message = "";
  let stack = "";
  if (error && typeof error === "object") {
    errorClass = errorClassOf(error);
    message = typeof error.message === "string"
      ? error.message
      : typeof error.error === "string" ? error.error : "";
    stack = typeof error.stack === "string" ? error.stack : "";
  } else if (typeof error === "string") {
    message = error;
    const match = /\b([A-Za-z_$][\w$]*(?:Error|Exception))\b/.exec(error);
    if (match) errorClass = match[1];
  } else if (error !== undefined && error !== null) {
    message = String(error);
  }
  if (!stack) stack = message ? `${errorClass}: ${message}` : errorClass;
  const normalized = normalizeStack(stack);
  return {
    error_class: stripAnsi(errorClass).trim() || "Error",
    message: stripAnsi(message),
    stack: normalized,
    frames: stackFrames(normalized || stack),
  };
}

/** Hash of error class + top frames (or normalized message) + source, digits/paths/ids stripped. */
export function fingerprintOf(input = {}) {
  const errorClass = normalizeMessage(input.error_class || "Error");
  const frames = Array.isArray(input.frames) && input.frames.length
    ? input.frames.map((frame) => normalizeMessage(frame)).filter(Boolean)
    : input.message ? [normalizeMessage(input.message)] : [];
  const source = normalizeMessage(input.source || "crash");
  return hashHex([errorClass, ...frames, source].join("|"));
}

function isoOf(now) {
  const value = typeof now === "function" ? now() : now ?? new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function errorFromInput(input) {
  const hasError = input.error !== undefined || input.error_class !== undefined || input.stack !== undefined
    || input.error_message !== undefined || input.error_name !== undefined;
  if (!hasError) return null;
  if (input.error !== undefined) {
    const normalized = normalizeError(input.error);
    const errorClass = stripAnsi(input.error_class ?? normalized.error_class).trim() || normalized.error_class;
    let stack = normalizeStack(input.stack ?? normalized.stack);
    if (!stack) stack = normalizeStack(errorClass);
    return {
      error_class: errorClass,
      stack,
      frames: stackFrames(stack),
      message: stripAnsi(input.msg ?? input.message ?? normalized.message ?? ""),
    };
  }
  let stack = normalizeStack(input.stack ?? input.error_message ?? "");
  let errorClass = input.error_class ?? input.error_name;
  if (!errorClass) {
    const first = String(stack).split("\n")[0] ?? "";
    const match = /^([A-Za-z_$][\w$]*(?:Error|Exception))\b/.exec(first);
    errorClass = match ? match[1] : "Error";
  }
  errorClass = stripAnsi(errorClass).trim() || "Error";
  const message = stripAnsi(input.msg ?? input.message ?? input.error_message ?? "");
  if (!stack) stack = normalizeStack(message ? `${errorClass}: ${message}` : errorClass);
  return { error_class: errorClass, stack, frames: stackFrames(stack), message };
}

/**
 * Build one uniform record. `defaults` supplies the emitter's source/version/pid/os/surface/now.
 * The fixed keys are always present; ids are null when not in play; error records carry
 * error_class, normalized stack and a fingerprint stable across paths, numbers and ids.
 */
export function buildRecord(input = {}, defaults = {}) {
  const error = errorFromInput(input);
  const source = stripAnsi(typeof input.source === "string" && input.source.trim() ? input.source : defaults.source ?? "service").trim() || "service";
  const component = stripAnsi(typeof input.component === "string" && input.component.trim()
    ? input.component
    : source === "crash" ? defaults.component ?? defaults.surface ?? "service" : source).trim();
  const event = stripAnsi(typeof input.event === "string" && input.event ? input.event : error ? "error" : "log");
  const rawLevel = typeof input.level === "string" ? input.level.toLowerCase() : "";
  const level = LOG_LEVELS.includes(rawLevel) ? rawLevel : error ? "error" : "info";
  const fingerprint = typeof input.fingerprint === "string" && input.fingerprint
    ? stripAnsi(input.fingerprint)
    : error
      ? fingerprintOf({ error_class: error.error_class, frames: error.frames, message: error.message, source: component })
      : hashHex([event, source].join("|"));
  const msg = input.msg ?? input.message ?? error?.message ?? (error ? input.error_message : undefined);
  const ts = typeof input.ts === "string" && input.ts
    ? stripAnsi(input.ts)
    : typeof input.ts === "number" && Number.isFinite(input.ts) ? new Date(input.ts).toISOString() : isoOf(defaults.now);
  const version = stripAnsi(typeof input.version === "string" && input.version ? input.version : defaults.version ?? "unknown");
  const record = {
    ts,
    level,
    event,
    fingerprint,
    source,
    version,
    pid: input.pid !== undefined ? input.pid : defaults.pid ?? null,
    ...Object.fromEntries(ID_KEYS.map((key) => [key, input[key] !== undefined && input[key] !== null
      ? typeof input[key] === "string" ? stripAnsi(input[key]) : input[key]
      : null])),
    os: typeof (input.os ?? defaults.os) === "string" ? stripAnsi(input.os ?? defaults.os) : input.os ?? defaults.os ?? null,
    surface: typeof (input.surface ?? defaults.surface) === "string" ? stripAnsi(input.surface ?? defaults.surface) : input.surface ?? defaults.surface ?? null,
    component,
  };
  if (error) {
    record.error_class = error.error_class;
    record.stack = error.stack;
  }
  if (msg !== undefined && msg !== null && String(msg) !== "") record.msg = maskPaths(stripAnsi(msg), false);
  const reserved = new Set([
    "ts", "level", "event", "fingerprint", "source", "version", "pid", "os", "surface", "component",
    "error", "error_class", "error_name", "error_message", "stack", "msg", "message", ...ID_KEYS,
  ]);
  for (const [key, value] of Object.entries(input)) {
    if (reserved.has(key) || value === undefined) continue;
    record[key] = typeof value === "string" ? stripAnsi(value) : value;
  }
  return record;
}
