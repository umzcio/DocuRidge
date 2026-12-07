import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { folderPage } from '@/lib/folders/service';

export const dynamic = 'force-dynamic';

function one(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/**
 * Every folder of the organisation, searched by name and listed a page at a
 * time (FOLDER_LIST_MAX each). The sidebar shows only the first of them and
 * links here when there are more.
 */
export default async function FoldersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getSession();
  if (!session) redirect('/login');
  const sp = await searchParams;
  const q = one(sp.q).trim();
  const { folders, total, page, pageCount } = await folderPage(session.orgId, {
    search: q,
    page: Number.parseInt(one(sp.page), 10) || 1,
  });
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (n > 1) params.set('page', String(n));
    const s = params.toString();
    return `/dashboard/folders${s ? `?${s}` : ''}`;
  };

  return (
    <main id="folders-main" className="px-6 lg:px-8 py-8 lg:py-10 max-w-[960px] mx-auto">
      <h1 className="text-[26px] sm:text-[28px] font-semibold tracking-[-0.022em] text-foreground leading-tight">Folders</h1>
      <p className="mt-1 text-[14px] text-muted-foreground">Every folder in your organisation. Create one with the + beside Folders in the sidebar.</p>

      <div className="mt-6 rounded-lg border border-border bg-card overflow-hidden">
        <form className="p-3 flex flex-wrap items-center gap-2 border-b border-border" method="get">
          <input
            type="search"
            name="q"
            defaultValue={q}
            maxLength={80}
            placeholder="Search folders by name"
            aria-label="Search folders"
            className="flex-1 min-w-[220px] h-9 px-3 rounded-md bg-card border border-border text-[13.5px] text-foreground placeholder:text-faint outline-none focus:border-primary focus:ring-3 focus:ring-primary/12"
          />
          <button type="submit" className="h-9 inline-flex items-center px-3 rounded-md text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors">
            Search
          </button>
        </form>

        {folders.length === 0 ? (
          <div className="p-16 text-center">
            <p className="text-[13.5px] text-muted-foreground">{q ? 'No folder matches that name.' : 'No folders yet.'}</p>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {folders.map((f) => (
              <li key={f.id}>
                <Link
                  href={`/dashboard/folders/${f.id}`}
                  className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-muted/40 transition-colors"
                >
                  <span className="text-[13.5px] font-medium text-foreground truncate">{f.name}</span>
                  <span className="text-[12px] text-faint tabular-nums">
                    {f.count} document{f.count === 1 ? '' : 's'}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}

        {pageCount > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-border">
            <span className="text-[12px] text-faint tabular-nums">
              {total} folders · page {page} of {pageCount}
            </span>
            <div className="flex items-center gap-2">
              {page > 1 ? (
                <Link href={pageHref(page - 1)} className="h-8 inline-flex items-center px-3 rounded-md text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors">
                  ← Prev
                </Link>
              ) : (
                <span className="h-8 inline-flex items-center px-3 rounded-md text-[13px] text-faint">← Prev</span>
              )}
              {page < pageCount ? (
                <Link href={pageHref(page + 1)} className="h-8 inline-flex items-center px-3 rounded-md text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors">
                  Next →
                </Link>
              ) : (
                <span className="h-8 inline-flex items-center px-3 rounded-md text-[13px] text-faint">Next →</span>
              )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
