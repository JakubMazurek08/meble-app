import { getJobSummary } from "@/lib/jobs-cache";

export const runtime = "nodejs";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ jobId: string }> },
): Promise<Response> {
  const { jobId } = await ctx.params;
  const summary = await getJobSummary(jobId);
  if (!summary) {
    return Response.json({ error: "Unknown jobId" }, { status: 404 });
  }
  return Response.json(summary);
}
