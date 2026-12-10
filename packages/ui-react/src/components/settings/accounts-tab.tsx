import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Button, Placeholder, ScreenHeader } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import type { BrainUiRoot } from "../../root.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { pendingApifyFocus } from "../../lib/apify-focus.js";
import { PiAccountsSection } from "./pi-accounts.js";
import { WebSearchSection } from "./web-search-settings.js";
import { ApifySection } from "./apify-section.js";
import { GoogleSection } from "./google-section.js";

const PANE_QUERY = "(min-width: 900px)";

/** The service a phone has drilled into, or none. */
type Drill = "apify" | "google" | null;

/**
 * Existing containers own their requests/flows; this combines their presence.
 * External services › Apify (#3163, R1 A) and Google (#4218) are inline on
 * desktop and drill-ins on phones, each with a Back that returns focus to its
 * row. On desktop the Google section follows the External services group as
 * its own region, so its heading outline (Google, then each part one level
 * down) stays the one its kit section draws.
 */
export function AccountsTab({ active }: { active: boolean }) {
  const root = useBrainUiRoot();
  const pane = useMediaQuery(PANE_QUERY);
  const [accounts, setAccounts] = useState<{ root: BrainUiRoot; present: boolean | null } | null>(
    null,
  );
  const [search, setSearch] = useState<{ root: BrainUiRoot; present: boolean | null } | null>(null);
  const [apify, setApify] = useState<{ root: BrainUiRoot; present: boolean | null } | null>(null);
  const [google, setGoogle] = useState<{ root: BrainUiRoot; present: boolean | null } | null>(null);
  const [drill, setDrill] = useState<{ root: BrainUiRoot; open: Drill } | null>(() => ({
    root,
    open: pendingApifyFocus(root) ? "apify" : null,
  }));
  /** The row a Back returns focus to. */
  const returning = useRef<Drill>(null);
  const tab = useRef<HTMLDivElement>(null);
  const accountPresence = useCallback(
    (present: boolean | null) => setAccounts({ root, present }),
    [root],
  );
  const searchPresence = useCallback(
    (present: boolean | null) => setSearch({ root, present }),
    [root],
  );
  const apifyPresence = useCallback(
    (present: boolean | null) => setApify({ root, present }),
    [root],
  );
  const googlePresence = useCallback(
    (present: boolean | null) => setGoogle({ root, present }),
    [root],
  );
  const a = accounts?.root === root ? accounts.present : null;
  const s = search?.root === root ? search.present : null;
  const p = apify?.root === root ? apify.present : null;
  const g = google?.root === root ? google.present : null;
  const drilled = !pane && drill?.root === root ? drill.open : null;
  // A "Why" link opening Accounts on a phone lands in the Apify detail.
  const [focusCheck, setFocusCheck] = useState({ active, pane, root });
  if (focusCheck.active !== active || focusCheck.pane !== pane || focusCheck.root !== root) {
    setFocusCheck({ active, pane, root });
    if (active && !pane && pendingApifyFocus(root)) {
      setDrill({ root, open: "apify" });
    }
  }
  useLayoutEffect(() => {
    const row = returning.current;
    if (!row || drilled) return;
    returning.current = null;
    tab.current?.querySelector<HTMLElement>(`[data-${row}-drill] [role="button"]`)?.focus();
  }, [drilled]);

  if (drilled === "google")
    return (
      <div ref={tab} className="min-h-0 flex-1 overflow-y-auto" data-google-detail>
        <div className="flex min-w-0 shrink-0 items-center border-b border-border px-3">
          <Button
            label="Back to accounts"
            tone="quiet"
            size="sm"
            block={false}
            reach
            onClick={() => {
              returning.current = "google";
              setDrill({ root, open: null });
            }}
          />
          <div className="min-w-0 flex-1">
            <ScreenHeader
              variant="nav"
              title="Google"
              subtitle="external services · Gmail"
              back={false}
              divider={false}
            />
          </div>
        </div>
        <div className="px-4 py-4">
          <GoogleSection active={active} layout="detail" />
        </div>
      </div>
    );
  if (drilled === "apify")
    return (
      <div ref={tab} className="min-h-0 flex-1 overflow-y-auto" data-apify-detail>
        <div className="flex min-w-0 shrink-0 items-center border-b border-border px-3">
          <Button
            label="Back to accounts"
            tone="quiet"
            size="sm"
            block={false}
            reach
            onClick={() => {
              returning.current = "apify";
              setDrill({ root, open: null });
            }}
          />
          <div className="min-w-0 flex-1">
            <ScreenHeader
              variant="nav"
              title="Apify"
              subtitle="external services · paid web extraction"
              back={false}
              divider={false}
            />
          </div>
        </div>
        <div className="px-4 py-4">
          <ApifySection active={active} layout="detail" />
        </div>
      </div>
    );

  // The pi and web-search empty state is about those two; Apify keeps its own section.
  const none = a === false && s === false;
  return (
    <div ref={tab} className="min-h-0 flex-1 overflow-y-auto">
      <ScreenHeader
        variant="nav"
        title="Accounts"
        subtitle="provider connections · web search · external services"
        back={false}
        divider={false}
      />
      <div className="px-4 pb-4">
        <PiAccountsSection active={active} onPresence={accountPresence} />
        <WebSearchSection active={active} onPresence={searchPresence} />
        {(p !== false || (!pane && g !== false)) && (
          <section aria-labelledby="external-services-heading" className="my-5 min-w-0 space-y-2">
            <h3 id="external-services-heading" className="text-sm font-semibold">
              External services
            </h3>
            {p !== false &&
              (pane ? (
                <ApifySection active={active} layout="inline" onPresence={apifyPresence} />
              ) : (
                <ApifySection
                  active={active}
                  layout="row"
                  onPresence={apifyPresence}
                  onOpen={() => setDrill({ root, open: "apify" })}
                />
              ))}
            {!pane && g !== false && (
              <GoogleSection
                active={active}
                layout="row"
                onPresence={googlePresence}
                onOpen={() => setDrill({ root, open: "google" })}
              />
            )}
          </section>
        )}
        {pane && g !== false && (
          <div className="my-5 min-w-0">
            <GoogleSection active={active} layout="inline" onPresence={googlePresence} />
          </div>
        )}
        {active &&
          (a === null || s === null) &&
          a !== true &&
          s !== true &&
          p !== true &&
          g !== true && <Placeholder variant="loading" lines={2} />}
        {active && none && (
          <Placeholder
            variant="empty"
            message="No other provider accounts or web-search providers are configured on this server."
          />
        )}
      </div>
    </div>
  );
}
