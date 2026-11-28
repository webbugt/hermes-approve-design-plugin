import Link from "next/link";

export default function NotFound() {
  return (
    <main>
      <h1>Not found</h1>
      <p>
        That document does not exist. <Link href="/">Back to all documents</Link>
      </p>
    </main>
  );
}
