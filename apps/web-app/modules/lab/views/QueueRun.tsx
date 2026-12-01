import type { PageProps } from '@marmeon/http';
import { Head } from '@marmeon/react';
import type { ShowQueueRunLabController } from '../controllers/QueueLabController.ts';

/** The progress of a batch or a flow, and what its jobs returned. Reload the page to see it move while a worker runs. */
export default function QueueRun({ kind, progress, notified, counts, summary }: PageProps<ShowQueueRunLabController>) {
  return (
    <main>
      <Head title={`A ${kind}`} />
      <h1>
        A {kind}: {progress.name}
      </h1>
      <progress max={100} value={progress.progress} />
      <p>
        {progress.processedJobs} of {progress.totalJobs} jobs done, {progress.failedJobs} failed ({progress.progress}%)
        {progress.cancelled ? ', cancelled' : ''}
        {progress.finished ? ', finished' : ''}
      </p>
      {kind === 'batch' && counts.length > 0 && <p>Words for each line: {counts.join(', ')}</p>}
      {kind === 'batch' && notified && (
        <p>
          The batch is done: its <code>then</code> job has run.
        </p>
      )}
      <p>Results are kept for an hour.</p>
      {summary && (
        <p>
          {summary.lines} lines, {summary.words} words in all.
        </p>
      )}
    </main>
  );
}
