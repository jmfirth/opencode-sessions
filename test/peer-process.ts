/** A second server process for processes.test.ts: joins, says so, and stays until killed. */
import { connect } from "../src/lib/processes.ts"
import { fakeContext } from "./fake-context.ts"

const [root, directory, data, running] = process.argv.slice(2) as [string, string, string, string]
await connect(fakeContext({ directory, data, running: new Set([running]) }), root)
process.stdout.write("ready\n")
setInterval(() => undefined, 1_000)
