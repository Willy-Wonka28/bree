"use client";

import { Check, Coins, Copy, Download, Plus, Wallet } from "iconoir-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useBree } from "@/components/providers/BreeProvider";
import { Icon } from "@/components/ui/Icon";
import { TopBar } from "@/components/ui/TopBar";
import { cn } from "@/lib/cn";
import { buildStatementCsv, statementFilename } from "@/lib/csv";
import { formatApyPercent, formatNgn, formatUsd, NGN_PER_USD, usdCentsToNgnKobo } from "@/lib/money";
import { getBreeMode } from "@/lib/mode";
import { useRequireAuth } from "@/lib/use-require-auth";

const ADD_FUNDS_PROMPT = "Add ₦100,000 from my bank into Sui USDC";
const CASHOUT_PROMPT = "Cash out $100 USDC to my Nigerian bank account";
const ADJUST_CAP_PROMPT = "Adjust my agent spend cap to $300";
const COPY_CONFIRM_MS = 2000;

/** Short form of the wallet address for the balance card, e.g. 0x454...678. */
function clipWalletAddress(address: string): string {
  if (address.length <= 10) return address;
  return `${address.slice(0, 5)}...${address.slice(-3)}`;
}

export default function ActivityPage() {
  const { isReady, isAuthenticated } = useRequireAuth();
  const { state, walletAddress, offRampRate, syncYield } = useBree();
  const treasury = state.treasury;
  const yieldSyncedRef = useRef(false);

  const [downloaded, setDownloaded] = useState(false);
  const downloadedTimer = useRef<number | null>(null);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (downloadedTimer.current !== null) window.clearTimeout(downloadedTimer.current);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  // Live mode: check the wallet's on-chain NAVI/Suilend positions once when Activity opens.
  useEffect(() => {
    if (!isReady || !isAuthenticated || yieldSyncedRef.current) return;
    yieldSyncedRef.current = true;
    void syncYield();
  }, [isReady, isAuthenticated, syncYield]);

  const handleCopyWallet = async () => {
    if (!walletAddress) return;
    try {
      await navigator.clipboard.writeText(walletAddress);
    } catch {
      // Clipboard access can be blocked; do not show a false confirmation.
      return;
    }
    setCopiedAddress(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedAddress(false), COPY_CONFIRM_MS);
  };

  const transactions = useMemo(() => treasury.transactions, [treasury.transactions]);

  const handleDownload = () => {
    const generatedAt = new Date();
    const mode = getBreeMode();
    const csv = buildStatementCsv(
      treasury,
      generatedAt,
      mode,
      mode === "demo" ? NGN_PER_USD : offRampRate,
    );
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = statementFilename(generatedAt, mode);
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    setDownloaded(true);
    if (downloadedTimer.current !== null) window.clearTimeout(downloadedTimer.current);
    downloadedTimer.current = window.setTimeout(() => setDownloaded(false), 2500);
  };

  if (!isReady || !isAuthenticated) {
    return null;
  }

  const suppliedToYieldUsdCents =
    treasury.suppliedToNaviUsdCents + treasury.suppliedToSuilendUsdCents;
  const blendedYieldApy =
    suppliedToYieldUsdCents > 0
      ? (treasury.suppliedToNaviUsdCents * treasury.apyPercent +
          treasury.suppliedToSuilendUsdCents * treasury.suilendApyPercent) /
        suppliedToYieldUsdCents
      : 0;
  // Only show an APY chip when some of the balance is actually supplied to yield.
  const stepUpNote = suppliedToYieldUsdCents > 0 && blendedYieldApy > 0
    ? `+${formatApyPercent(blendedYieldApy)}`
    : null;
  const capHasCents = treasury.spendCapUsdCents % 100 !== 0;
  // Demo mode keeps the fixed preview rate; live mode uses PajCash's off-ramp
  // rate and never silently falls back to the demo 1,600 rate.
  const ngnRate = getBreeMode() === "demo" ? NGN_PER_USD : offRampRate;

  return (
    <div className="relative z-10 flex h-dvh flex-col overflow-hidden">
      <TopBar active="activity" />

      <main className="relative z-10 flex w-full min-h-0 flex-1 flex-col overflow-hidden px-4 py-gutter-lg sm:px-page-margin">
        <div className="chat-scroll mx-auto flex w-full min-h-0 max-w-6xl flex-1 flex-col overflow-y-auto lg:overflow-hidden">
          <div className="animate-overlay grid w-full grid-cols-1 items-stretch gap-gutter-md lg:grid-cols-12">
            {/* LEFT COLUMN: balance, then yield and agent spend */}
            <div className="flex flex-col gap-gutter-md lg:col-span-5">
              <section
                aria-label="Available balance"
                className="glass-panel flex flex-col gap-gutter-lg rounded-xl p-gutter-lg"
              >
                <header className="flex items-center justify-between gap-gutter-sm">
                  <div className="flex min-w-0 items-center gap-gutter-sm">
                    <Wallet
                      aria-hidden="true"
                      width="1em"
                      height="1em"
                      strokeWidth={1.7}
                      className="shrink-0 text-title-md text-on-surface-glass"
                    />
                    <span className="truncate font-body text-label-lg text-dark-on-surface-variant">
                      Available Balance
                    </span>
                  </div>
                  {walletAddress ? (
                    <button
                      type="button"
                      onClick={() => void handleCopyWallet()}
                      aria-label={copiedAddress ? "Wallet address copied" : "Copy wallet address"}
                      title={walletAddress}
                      className="inline-flex shrink-0 items-center gap-gutter-xs rounded-full bg-white px-gutter-sm py-gutter-xs text-midnight-deep transition-transform duration-state-change active:scale-95"
                    >
                      <span className="font-body text-label-md tabular-nums">
                        {clipWalletAddress(walletAddress)}
                      </span>
                      <span
                        aria-hidden="true"
                        className="relative inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center text-title-md leading-none"
                      >
                        <Copy
                          width="1em"
                          height="1em"
                          strokeWidth={2.2}
                          className={cn(
                            "absolute transition-all duration-200",
                            copiedAddress ? "scale-50 -rotate-45 opacity-0" : "scale-100 rotate-0 opacity-100",
                          )}
                        />
                        <Check
                          width="1em"
                          height="1em"
                          strokeWidth={2.2}
                          className={cn(
                            "absolute transition-all duration-200",
                            copiedAddress ? "scale-100 rotate-0 opacity-100" : "scale-50 rotate-45 opacity-0",
                          )}
                        />
                      </span>
                      <span className="sr-only" aria-live="polite">
                        {copiedAddress ? "Wallet address copied" : ""}
                      </span>
                    </button>
                  ) : null}
                </header>

                <div>
                  <h1 className="font-headline text-display-lg-mobile tabular-nums text-on-surface-glass md:text-display-lg">
                    {formatUsd(treasury.balanceUsdCents)}
                  </h1>
                  <div className="mt-gutter-sm inline-flex items-center rounded-full glass-subpanel px-gutter-md py-gutter-xs">
                    <span className="font-body text-label-md tabular-nums text-dark-on-surface-variant">
                      {ngnRate
                        ? formatNgn(usdCentsToNgnKobo(treasury.balanceUsdCents, ngnRate))
                        : "Rate unavailable"}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-gutter-sm">
                  <Link
                    href={`/chat?prompt=${encodeURIComponent(ADD_FUNDS_PROMPT)}`}
                    className="glass-subpanel flex items-center justify-center gap-gutter-sm rounded-full px-gutter-sm py-gutter-sm text-on-surface-glass transition-transform duration-state-change active:scale-95"
                  >
                    <Plus
                      aria-hidden="true"
                      width="1em"
                      height="1em"
                      strokeWidth={2.4}
                      className="shrink-0 text-title-lg text-money-up"
                    />
                    <span className="font-body text-body-md">Add Funds</span>
                  </Link>
                  <Link
                    href={`/chat?prompt=${encodeURIComponent(CASHOUT_PROMPT)}`}
                    className="glass-subpanel flex items-center justify-center gap-gutter-sm rounded-full px-gutter-sm py-gutter-sm text-on-surface-glass transition-transform duration-state-change active:scale-95"
                  >
                    <Coins
                      aria-hidden="true"
                      width="1em"
                      height="1em"
                      strokeWidth={2.2}
                      className="shrink-0 text-title-lg"
                    />
                    <span className="font-body text-body-md">Cashout</span>
                  </Link>
                </div>
              </section>

              <div className="grid grid-cols-1 gap-gutter-md sm:grid-cols-2">
                <section
                  aria-label="Total yield earned"
                  className="glass-panel flex flex-col justify-between gap-gutter-md rounded-xl p-gutter-lg"
                >
                  <div className="flex items-center justify-between gap-gutter-sm">
                    <span className="font-body text-label-lg text-dark-on-surface-variant">
                      Total Yield Earned
                    </span>
                    {stepUpNote ? (
                      <span className="inline-flex items-center gap-gutter-xs rounded-full bg-money-up/15 px-gutter-sm py-gutter-xs font-body text-label-sm tabular-nums text-money-up">
                        {stepUpNote}
                      </span>
                    ) : null}
                  </div>
                  <p className="font-headline text-headline-lg tabular-nums text-on-surface-glass">
                    {formatUsd(treasury.yieldEarnedUsdCents, { signed: true })}
                  </p>
                </section>

                <section
                  aria-label="Agent spend this month"
                  className="glass-panel flex flex-col justify-between gap-gutter-md rounded-xl p-gutter-lg"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-body text-label-lg text-dark-on-surface-variant">Agent Spend</span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-x-gutter-sm gap-y-gutter-xs">
                    <p className="font-headline text-headline-lg tabular-nums text-on-surface-glass">
                      {formatUsd(treasury.spentUsdCents)}
                      <span className="font-body text-title-md text-dark-on-surface-variant">
                        /{formatUsd(treasury.spendCapUsdCents, { decimals: capHasCents })}
                      </span>
                    </p>
                    <a
                      href={`/chat?prompt=${encodeURIComponent(ADJUST_CAP_PROMPT)}`}
                      className="shrink-0 whitespace-nowrap font-body text-label-md text-on-surface-glass underline underline-offset-4"
                    >
                      Adjust cap
                    </a>
                  </div>
                </section>
              </div>
            </div>

            {/* RIGHT COLUMN: recent transactions */}
            <section
              aria-label="Recent transactions"
              className="glass-panel flex min-h-0 flex-1 flex-col gap-gutter-md rounded-xl p-gutter-lg lg:col-span-7"
            >
              <header className="flex items-center justify-between gap-gutter-sm">
                <h2 className="font-headline text-title-md text-on-surface-glass">Recent transactions</h2>
                <button
                  type="button"
                  onClick={handleDownload}
                  aria-label={downloaded ? "Statement downloaded" : "Download statement CSV"}
                  title={downloaded ? "Downloaded" : "Download a CSV of your activity"}
                  className="inline-flex shrink-0 items-center justify-center text-on-surface-glass transition-opacity duration-state-change hover:opacity-80 active:scale-95"
                >
                  {downloaded ? (
                    <Check aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-md" />
                  ) : (
                    <Download aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className="text-headline-md" />
                  )}
                  <span className="sr-only" aria-live="polite">
                    {downloaded ? "Downloaded" : "Download"}
                  </span>
                </button>
              </header>

              {transactions.length === 0 ? (
                <p className="font-body text-body-md text-white/55">
                  No transactions yet. Add funds or cash out from Chat and they will show here.
                </p>
              ) : (
                <ul className="flex flex-col gap-gutter-sm">
                  {transactions.map((tx) => (
                    <li
                      key={tx.id}
                      className="glass-subpanel flex items-center justify-between gap-gutter-sm rounded-md px-gutter-md py-gutter-sm"
                    >
                      <div className="flex min-w-0 items-center gap-gutter-sm">
                        <span className="inline-flex shrink-0 items-center justify-center text-on-surface-glass">
                          <Icon name={tx.icon} className="text-headline-md" />
                        </span>
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate font-body text-body-md text-on-surface-glass">
                            {tx.title}
                          </span>
                          <span className="truncate font-body text-label-sm text-dark-on-surface-variant">
                            {tx.whenLabel}
                          </span>
                        </div>
                      </div>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap text-right font-body text-title-md tabular-nums",
                          tx.direction === "in" ? "text-money-up" : "text-money-down",
                        )}
                      >
                        {tx.amountLabel}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}
