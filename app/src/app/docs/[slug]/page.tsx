import Link from "next/link";
import { notFound } from "next/navigation";
import IssueViewer from "@/components/IssueViewer";
import { readDecisions, readDocument } from "@/lib/storage";
import { isValidSlug } from "@/lib/validation";

export const dynamic = "force-dynamic";

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!isValidSlug(slug)) notFound();
  const doc = await readDocument(slug);
  if (!doc) notFound();
  // readDecisions returns a null-prototype map; client components only accept plain objects.
  const decisions = Object.fromEntries(Object.entries(await readDecisions(slug)));

  const issues = doc.issues.map((i) => ({
    id: i.id,
    title: i.title,
    html: i.html,
    card: i.card,
    screenshots: i.screenshots,
  }));
  // Open on the first undecided issue so a returning reviewer continues where they stopped.
  const firstOpen = issues.findIndex((i) => !Object.hasOwn(decisions, i.id));

  return (
    <main>
      <p className="crumbs">
        <Link href="/">All documents</Link> / <code>{slug}</code> · board <code>{doc.meta.board}</code>
      </p>
      <IssueViewer
        slug={slug}
        title={doc.meta.title}
        issues={issues}
        initialDecisions={decisions}
        initialIndex={firstOpen === -1 ? 0 : firstOpen}
      />
    </main>
  );
}
