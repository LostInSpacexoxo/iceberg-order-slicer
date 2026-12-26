import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  check,
  D,
  decimal,
  plan,
  SlicerError,
  type Market,
  type Input,
  type Plan,
} from "./plan.js";
import { orderId, type Fill } from "./venues.js";

export interface Header {
  type: "plan";
  version: 1;
  live: boolean;
  account?: string;
  input: Input;
  market: Market;
  schedule: Plan;
}
type Event =
  | { type: "intent"; index: number }
  | { type: "placed"; id: string }
  | ({ type: "fill"; id: string } & Fill)
  | { type: "cancel-requested" | "cancel-accepted"; id: string };

export class Ledger {
  index = 0;
  ambiguous = false;
  openId?: string;
  stopped = false;
  private ids = new Set<string>();
  private partial = new D(0);
  private filled = new D(0);
  private canceled = new D(0);
  constructor(
    readonly header: Header,
    private readonly append: (event: Event) => void,
  ) {}
  get child() {
    return this.header.schedule.children[this.index];
  }
  record(event: Event) {
    this.apply(event);
    this.append(event);
  }
  apply(event: Event) {
    const child = this.child;
    check(child, "Journal exceeds schedule");
    switch (event.type) {
      case "intent":
        check(
          !this.stopped &&
            !this.openId &&
            !this.ambiguous &&
            event.index === this.index,
          "Unexpected intent",
        );
        this.ambiguous = true;
        break;
      case "placed":
        check(
          this.ambiguous &&
            typeof event.id === "string" &&
            !this.ids.has(event.id),
          "Unexpected placement",
        );
        this.openId = orderId(event.id);
        this.ids.add(event.id);
        this.ambiguous = false;
        break;
      case "cancel-requested":
      case "cancel-accepted":
        check(
          this.openId && event.id === this.openId,
          "Unexpected cancellation",
        );
        this.stopped = true;
        break;
      case "fill": {
        check(this.openId && event.id === this.openId, "Unexpected fill");
        const qty = decimal(child.qty);
        const cumulative = decimal(event.filled, true);
        check(
          cumulative.gte(this.partial) && cumulative.lte(qty),
          "Non-monotonic or excessive fill",
        );
        this.filled = this.filled.add(cumulative.minus(this.partial));
        this.partial = cumulative;
        if (event.state === "open") break;
        if (event.state === "canceled") {
          this.canceled = qty.minus(cumulative);
          this.stopped = true;
        } else
          check(
            event.state === "filled" && qty.eq(cumulative),
            "Unconfirmed full fill",
          );
        this.openId = undefined;
        this.partial = new D(0);
        this.index++;
        break;
      }
      default:
        throw new SlicerError("Unknown journal event");
    }
  }
  summary() {
    const { input, schedule, live } = this.header;
    return {
      exchange: input.exchange,
      symbol: input.symbol,
      side: input.side,
      live,
      parent: schedule.parent,
      filled: this.filled.toFixed(),
      open: this.openId
        ? new D(this.child!.qty).minus(this.partial).toFixed()
        : "0",
      openId: this.openId,
      remaining: new D(schedule.parent).minus(this.filled).toFixed(),
      residual: schedule.residual,
      canceled: this.canceled.toFixed(),
      ambiguous: this.ambiguous,
      stopped: this.stopped,
      complete: !this.child && !this.stopped,
    };
  }
}

export function same(a: unknown, b: unknown) {
  return isDeepStrictEqual(a, b);
}
function replay(bytes: Buffer, append: (event: Event) => void) {
  const lines = bytes.toString("utf8").trimEnd().split("\n");
  const header: Header = JSON.parse(lines[0]!);
  check(
    header.type === "plan" &&
      header.version === 1 &&
      typeof header.live === "boolean" &&
      same(header.schedule, plan(header.input, header.market)),
    "Invalid journal plan",
  );
  const ledger = new Ledger(header, append);
  for (let i = 1; i < lines.length; i++) ledger.apply(JSON.parse(lines[i]!));
  return ledger;
}
export function status(path: string) {
  const bytes = readFileSync(path);
  return replay(
    bytes.subarray(0, bytes.lastIndexOf(10) + 1),
    () => {},
  ).summary();
}

// The newline commits a record. A torn placement leaves a durable intent.
export async function withJournal<T>(
  path: string | undefined,
  create: (() => Promise<Header>) | undefined,
  work: (ledger: Ledger) => Promise<T>,
) {
  if (!path) {
    check(create, "Journal required");
    return work(new Ledger(await create(), () => {}));
  }
  const lock = path + ".lock";
  let owner: number;
  try {
    owner = openSync(lock, "wx", 0o600);
  } catch {
    throw new SlicerError("Journal locked or inaccessible");
  }
  try {
    writeFileSync(owner, String(process.pid));
    const flags = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW;
    const header = create ? await create() : undefined;
    const fd = openSync(
      path,
      flags | (header ? constants.O_CREAT | constants.O_EXCL : 0),
      0o600,
    );
    try {
      const stat = fstatSync(fd);
      check(
        stat.isFile() && stat.nlink === 1,
        "Expected dedicated journal file",
      );
      const append = (entry: Header | Event) => {
        writeFileSync(
          fd,
          JSON.stringify({ ...entry, at: new Date().toISOString() }) + "\n",
        );
        fsyncSync(fd);
      };
      if (header) {
        append(header);
        if (process.platform !== "win32") {
          const dir = openSync(dirname(path), "r");
          try {
            fsyncSync(dir);
          } finally {
            closeSync(dir);
          }
        }
        return await work(new Ledger(header, append));
      }
      const bytes = readFileSync(fd);
      const length = bytes.lastIndexOf(10) + 1;
      const ledger = replay(bytes.subarray(0, length), append);
      if (bytes.length !== length) {
        ftruncateSync(fd, length);
        fsyncSync(fd);
      }
      return await work(ledger);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(owner);
    unlinkSync(lock);
  }
}
