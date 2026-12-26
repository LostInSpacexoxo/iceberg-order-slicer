import { loopback, response } from "./fixture.mjs";
const exchange = process.argv[process.argv.indexOf("--exchange") + 1];
await loopback((call) => response(exchange, call), true);
