import { subscribeProgress } from "@/lib/progress-store";

export const runtime = "nodejs";

function toSseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ jobId: string }> },
): Promise<Response> {
  const { jobId } = await ctx.params;

  let unsubscribe: (() => void) | undefined;
  let keepAlive: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();

      controller.enqueue(
        encoder.encode(`event: open\ndata: ${JSON.stringify({ jobId })}\n\n`),
      );

      unsubscribe = subscribeProgress(jobId, (evt) => {
        controller.enqueue(encoder.encode(toSseData(evt)));
      });

      // Keep-alive ping to avoid proxies closing idle connections.
      keepAlive = setInterval(() => {
        controller.enqueue(encoder.encode(`event: ping\ndata: {}\n\n`));
      }, 15000);
    },
    cancel() {
      if (keepAlive) clearInterval(keepAlive);
      if (unsubscribe) unsubscribe();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
