// Every test runs against a home of its own. A CollieService that is given no `configDir` reads and
// writes `~/.config/collie`, so a test that writes a setting, a source, a Coordinator or an app
// would otherwise leave it in the person's real configuration — and a test that lists Tasks would
// read the real stores.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "collie-test-home-"));
