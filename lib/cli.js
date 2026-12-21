import { syncModels } from './sync.js'

const args = new Set(process.argv.slice(2))
const dryRun = args.has('--dry-run')
const report = await syncModels({ dryRun })
console.log(JSON.stringify(report, null, 2))
process.exitCode = report.ok ? 0 : 1
