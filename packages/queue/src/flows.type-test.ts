// What `queue.flow()`, `job.children()` and `job.childResults()` take and give back — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import { fakeJobContext } from './fake-context.ts';
import { Queue, type ChildOutcome, type DispatchedFlow, type FlowNode, type FlowOptions, type JobContext } from './index.ts';

declare const queue: Queue;
declare const job: JobContext;

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ reportId: v.number() });
  handle(): void {}
}

class ChartJob {
  static readonly job = 'test.chart';
  static readonly schema = v.object({ chart: v.string() });
  static readonly result = v.object({ url: v.string() });
  handle(): { url: string } {
    return { url: 'x' };
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({ n: v.number() });
  handle(): void {}
}

class DateJob {
  static readonly job = 'test.date';
  static readonly schema = v.object({ at: v.date() });
  handle(): void {}
}

class ValueJob {
  static readonly job = 'test.value';
  static readonly schema = v.object({});
  handle(): string {
    return 'lost';
  }
}

// A flow resolves with the id of the flow, the id of its parent and the ids of its children.
export const dispatched: Promise<DispatchedFlow> = queue.flow(
  ReportJob,
  { reportId: 1 },
  [
    [ChartJob, { chart: 'a' }],
    [PlainJob, { n: 1 }],
  ],
  { name: 'report', onChildFailure: 'continue' },
);
export async function shape(): Promise<void> {
  const flow = await queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]]);
  const id: string = flow.id;
  const parent: string = flow.jobId;
  const children: readonly string[] = flow.childIds;
  const nested: readonly DispatchedFlow[] = flow.flows;

  void [id, parent, children, nested];
}

// The parent takes its own payload.
// @ts-expect-error -- `reportId` is a number
queue.flow(ReportJob, { reportId: '1' }, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- ChartJob takes another payload than ReportJob
queue.flow(ReportJob, { chart: 'a' }, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- a job class is needed
queue.flow({ job: 'x' }, {}, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- a payload is JSON: no Date
queue.flow(DateJob, { at: new Date() }, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- a parent keeps no value its class does not declare
queue.flow(ValueJob, {}, [[ChartJob, { chart: 'a' }]]);

// Each child takes the payload of its own class.
// @ts-expect-error -- `chart` is text
queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 1 }]]);
queue.flow(ReportJob, { reportId: 1 }, [
  [ChartJob, { chart: 'a' }],
  // @ts-expect-error -- the second child takes the payload of PlainJob
  [PlainJob, { chart: 'b' }],
]);
// @ts-expect-error -- a child is a pair, not a class
queue.flow(ReportJob, { reportId: 1 }, [ChartJob]);
// @ts-expect-error -- a child payload is JSON: no Date
queue.flow(ReportJob, { reportId: 1 }, [[DateJob, { at: new Date() }]]);
// @ts-expect-error -- a child keeps no value its class does not declare
queue.flow(ReportJob, { reportId: 1 }, [[ValueJob, {}]]);

// Mapping a list gives children too, and each payload is checked against its class.
export const mapped = queue.flow(
  ReportJob,
  { reportId: 1 },
  ['a', 'b'].map((chart) => [ChartJob, { chart }] as const),
);
export const mappedWrong = queue.flow(
  ReportJob,
  { reportId: 1 },
  // @ts-expect-error -- `chart` is text
  [1, 2].map((chart) => [ChartJob, { chart }] as const),
);

// Options: no unique key, a name that is text, `onChildFailure` one of two words.
// @ts-expect-error -- flow() queues no unique jobs
queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { unique: 'k' });
// The only value of `unique` is the message that says what to do.
export const uniqueMessage: FlowOptions['unique'] = 'flow() queues no unique jobs — dispatch them one by one';
// @ts-expect-error -- any other text is not the message
export const uniqueOther: FlowOptions['unique'] = 'k';
// @ts-expect-error -- the name is text
queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { name: 5 });
// @ts-expect-error -- onChildFailure is 'fail' or 'continue'
queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { onChildFailure: 'ignore' });

// `children()` lists the children with how they ended.
export const children: Promise<readonly ChildOutcome[]> = job.children();
export async function outcomes(): Promise<void> {
  const [first] = await job.children();
  const status: 'processed' | 'failed' | 'pending' | undefined = first?.status;
  const name: string | undefined = first?.job;
  // @ts-expect-error -- the status is `processed`, `failed` or `pending`
  const other: 'skipped' | undefined = first?.status;

  void [status, name, other];
}

// `childResults()` gives the results of the class, typed by its `static result`.
export async function results(): Promise<void> {
  const urls: { url: string }[] = await job.childResults(ChartJob);
  const text: string = (await job.childResults(ChartJob))[0]!.url;
  // @ts-expect-error -- the result of ChartJob has no `size`
  const size: number = (await job.childResults(ChartJob))[0]!.size;

  void [urls, text, size];
}

// @ts-expect-error -- PlainJob keeps no result: add static result to its class
job.childResults(PlainJob);
// @ts-expect-error -- a job class is needed
job.childResults({ job: 'x' });

// The context of a test has the same members, typed the same way.
export async function inATest(): Promise<void> {
  const context = fakeJobContext();
  const urls: { url: string }[] = await context.childResults(ChartJob);
  const children: readonly ChildOutcome[] = await context.children();

  void [urls, children];
}

// @ts-expect-error -- a class is needed
fakeJobContext().childResults();
// @ts-expect-error -- PlainJob keeps no result: add static result to its class
fakeJobContext().childResults(PlainJob);

// A nested flow is a node made by `flowNode()`, typed like `flow()`: the parent and each child take the payload of their own class.
export const node: FlowNode = queue.flowNode(
  ReportJob,
  { reportId: 1 },
  [
    [ChartJob, { chart: 'a' }],
    [PlainJob, { n: 1 }],
  ],
  { name: 'inner', onChildFailure: 'continue' },
);
export const nested: Promise<DispatchedFlow> = queue.flow(ReportJob, { reportId: 2 }, [[ChartJob, { chart: 'b' }]], {
  flows: [node, queue.flowNode(ReportJob, { reportId: 3 }, [[PlainJob, { n: 2 }]], { flows: [node] })],
});
// @ts-expect-error -- the parent of the inner node takes a number for `reportId`
queue.flowNode(ReportJob, { reportId: '1' }, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- the child of the inner node takes the payload of ChartJob
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 1 }]]);
// @ts-expect-error -- ChartJob takes another payload than ReportJob
queue.flowNode(ReportJob, { chart: 'a' }, [[ChartJob, { chart: 'a' }]]);
// @ts-expect-error -- a child of a node is a pair, not a class
queue.flowNode(ReportJob, { reportId: 1 }, [ChartJob]);
// A payload that is wrong inside a node nested in a node is wrong where that node is made.
export const deep = queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], {
  flows: [
    queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], {
      // @ts-expect-error -- the inner node's own payload is wrong
      flows: [queue.flowNode(ReportJob, { reportId: 'x' }, [[ChartJob, { chart: 'a' }]])],
    }),
  ],
});
// @ts-expect-error -- a node takes no queue: the outer flow decides where it runs
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { queue: 'x' });
// @ts-expect-error -- a node takes no delay
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { delay: 5 });
// @ts-expect-error -- a node takes no connection
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { connection: 'x' });
// @ts-expect-error -- a node takes no priority
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { priority: 1 });
// Only flowNode() makes a node: an object that has the same fields is none, whether fresh or not.
const lookalike = { parent: [ReportJob, { reportId: 1 }], children: [], options: {} };

// @ts-expect-error -- a node carries the brand of flowNode()
export const forged: FlowNode = lookalike;
// @ts-expect-error -- an empty object is no node
export const empty: FlowNode = {};
// A FlowOptions variable may hold a queue, which a node refuses at run time: the type refuses it before.
declare const wide: FlowOptions;
// @ts-expect-error -- FlowOptions may carry queue, connection, delay and priority, which a node takes none of
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], wide);
// @ts-expect-error -- `flows` takes nodes, not pairs of a class and a payload
queue.flow(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }]], { flows: [[ReportJob, { reportId: 1 }]] });
// @ts-expect-error -- the flow of a node is no tuple of tuples: a child of a node is no nested array
queue.flowNode(ReportJob, { reportId: 1 }, [[ChartJob, { chart: 'a' }], [[PlainJob, { n: 1 }]]]);
