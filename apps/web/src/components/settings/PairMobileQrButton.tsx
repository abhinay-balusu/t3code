import {
  connectedPairingEndpoints,
  delegatableScopes,
  pairingScopePreset,
  resolveCurrentOriginPairingUrl,
  resolveDirectPairingUrl,
} from "@t3tools/client-runtime/environment-access";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthPairingCredentialResult } from "@t3tools/contracts/auth";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { CheckIcon, CopyIcon, QrCodeIcon, RefreshCwIcon } from "lucide-react";
import { useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowSecond } from "../../hooks/useNowSecond";
import { cn } from "../../lib/utils";
import { authEnvironment } from "../../state/auth";
import {
  type EnvironmentPresentation,
  useRelayEnvironmentDiscovery,
} from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import {
  readEnvironmentScope,
  useEnvironmentSessionState,
  usePreparedConnection,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function mergePairingEndpoints(
  primary: ReadonlyArray<AdvertisedEndpoint>,
  secondary: ReadonlyArray<AdvertisedEndpoint>,
): ReadonlyArray<AdvertisedEndpoint> {
  if (primary.length === 0) return secondary;
  if (secondary.length === 0) return primary;
  const seenOrigins = new Set<string>();
  const merged: AdvertisedEndpoint[] = [];
  for (const endpoint of [...primary, ...secondary]) {
    let key = endpoint.httpBaseUrl;
    try {
      key = new URL(endpoint.httpBaseUrl).origin;
    } catch {}
    if (seenOrigins.has(key)) continue;
    seenOrigins.add(key);
    merged.push(endpoint);
  }
  return merged;
}

type PairMobileQrButtonProps = {
  readonly environment: EnvironmentPresentation;
  readonly advertisedEndpoints?: ReadonlyArray<AdvertisedEndpoint>;
};

export function PairMobileQrButton({
  environment,
  advertisedEndpoints = [],
}: PairMobileQrButtonProps) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const relayDiscovery = useRelayEnvironmentDiscovery();
  const connectHttpBaseUrl =
    relayDiscovery.environments.get(environmentId)?.environment.endpoint.httpBaseUrl;
  const pairingDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "remoteClients",
    m,
  );
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [isMinting, setIsMinting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [credentialResult, setCredentialResult] = useState<AuthPairingCredentialResult | null>(
    null,
  );
  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(null);
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const dialogSessionRef = useRef(0);

  const nowMs = toServerClock(environmentId, useNowSecond());
  const { copyToClipboard, isCopied } = useCopyToClipboard<{ value: string }>({
    onCopy: ({ value }) => setCopiedValue(value),
    onError: (copyError) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy to clipboard`,
          description: thrownErrorMessage(copyError, m) ?? copyError.message,
        }),
      );
    },
  });

  const endpoints = mergePairingEndpoints(
    advertisedEndpoints.filter((endpoint) => endpoint.status !== "unavailable"),
    connectedPairingEndpoints(
      {
        entry: environment.entry,
        directEndpoints: environment.serverConfig?.directEndpoints,
        prepared,
        connectHttpBaseUrl,
      },
      m,
    ),
  );
  const qrEndpoints = endpoints.filter((endpoint) => endpoint.reachability !== "loopback");
  const selectedEndpoint =
    (selectedEndpointId !== null
      ? qrEndpoints.find((endpoint) => endpoint.id === selectedEndpointId)
      : undefined) ??
    qrEndpoints.find((endpoint) => endpoint.isDefault) ??
    qrEndpoints[0] ??
    null;

  const credential = credentialResult?.credential ?? null;
  const pairingUrl =
    credential === null
      ? null
      : selectedEndpoint !== null
        ? resolveDirectPairingUrl(selectedEndpoint.httpBaseUrl, credential)
        : resolveCurrentOriginPairingUrl(credential, window.location.href);
  const expiresAtIso =
    credentialResult === null ? null : DateTime.formatIso(credentialResult.expiresAt);
  const isExpired =
    credentialResult !== null && DateTime.toEpochMillis(credentialResult.expiresAt) <= nowMs;
  const isLinkCopied = isCopied && copiedValue === pairingUrl;
  const isCodeCopied = isCopied && copiedValue === credential;

  const mint = async () => {
    const allowedScopes = delegatableScopes(sessionState.data);
    const scopes = pairingScopePreset("standard", allowedScopes);
    if (
      scopes.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !scopes.every((scope) => readEnvironmentScope(environmentId, scope))
    ) {
      setError(gt`This connection does not have permission to create pairing links.`);
      return;
    }
    const requestSession = ++dialogSessionRef.current;
    setIsMinting(true);
    setError(null);
    const result = await createPairingCredential({
      environmentId,
      input: {
        label: gt`Mobile (QR)`,
        scopes,
      },
    });
    if (requestSession !== dialogSessionRef.current) return;
    if (result._tag === "Success") {
      setCredentialResult(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Failed to create pairing QR code.`,
      );
    }
    setIsMinting(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      dialogSessionRef.current += 1;
      setIsMinting(false);
      setError(null);
      setCredentialResult(null);
      setSelectedEndpointId(null);
      setCopiedValue(null);
    }
  };

  const handleOpen = () => {
    setOpen(true);
    void mint();
  };

  const button = (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={pairingDenial !== undefined}
      onClick={handleOpen}
    >
      <QrCodeIcon aria-hidden className="size-3.5" />
      <T>Pair mobile (QR)</T>
    </Button>
  );

  return (
    <>
      {pairingDenial !== undefined ? (
        <ManagedControl reason={pairingDenial}>{button}</ManagedControl>
      ) : (
        button
      )}
      <Dialog open={open && pairingDenial === undefined} onOpenChange={handleOpenChange}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Pair mobile device</T>
            </DialogTitle>
            <DialogDescription>
              <T>Scan this QR code with the T3 Code mobile app to pair with this server.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {isMinting && credentialResult === null ? (
              <div className="flex min-h-48 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner />
                <T>Generating pairing QR code…</T>
              </div>
            ) : error !== null ? (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
                {error}
              </div>
            ) : credentialResult !== null ? (
              <>
                {qrEndpoints.length > 1 ? (
                  <div
                    className="space-y-1.5"
                    role="radiogroup"
                    aria-label={gt`Endpoint the pairing QR code and URL use`}
                  >
                    <p className="text-2xs text-muted-foreground">
                      <T>Reach this machine via</T>
                    </p>
                    {qrEndpoints.map((endpoint) => {
                      const isSelected = endpoint.id === selectedEndpoint?.id;
                      return (
                        <button
                          key={endpoint.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          className={cn(
                            "flex w-full items-baseline justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            isSelected
                              ? "border-foreground/60 bg-muted/30"
                              : "border-border/50 hover:bg-muted/20",
                          )}
                          onClick={() => setSelectedEndpointId(endpoint.id)}
                        >
                          <span
                            className={cn(
                              "text-xs font-medium",
                              isSelected ? "text-foreground" : "text-muted-foreground",
                            )}
                          >
                            {endpoint.label}
                          </span>
                          <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                            {endpoint.httpBaseUrl}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                {pairingUrl !== null && !isExpired ? (
                  <div className="flex flex-col items-center gap-3">
                    <div className="rounded-xl bg-white p-3">
                      <QRCodeSvg
                        value={pairingUrl}
                        size={184}
                        level="M"
                        marginSize={1}
                        title={gt`Pairing QR code. Scan with the T3 Code mobile app`}
                      />
                    </div>
                    <div className="flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
                      <SharedTooltipTrigger
                        render={
                          <code
                            data-broadcast-private
                            className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
                          >
                            {pairingUrl}
                          </code>
                        }
                        label={pairingUrl}
                      />
                      <Button
                        size="xs"
                        variant="ghost"
                        className="shrink-0"
                        onClick={() => copyToClipboard(pairingUrl, { value: pairingUrl })}
                      >
                        {isLinkCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                        {isLinkCopied ? gt`Copied` : gt`Copy link`}
                      </Button>
                    </div>
                  </div>
                ) : isExpired ? (
                  <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-4 text-center text-xs text-muted-foreground">
                    <T>This pairing code expired. Generate a new code to pair your device.</T>
                  </div>
                ) : (
                  <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
                    <p>
                      <T>
                        No reachable network URL is advertised for this server. Start it with{" "}
                        <code>vp run dev:share</code> for Tailscale HTTPS, or copy the pairing code
                        below.
                      </T>
                    </p>
                    <code
                      data-broadcast-private
                      className="block truncate rounded border border-border/50 bg-background px-2 py-1 font-mono text-2xs text-foreground"
                    >
                      {credential}
                    </code>
                  </div>
                )}
                {expiresAtIso !== null && !isExpired ? (
                  <p className="text-center text-xs text-muted-foreground">
                    {formatExpiresInLabel(expiresAtIso, nowMs, m)}
                  </p>
                ) : null}
              </>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button size="sm" variant="outline" disabled={isMinting} onClick={() => void mint()}>
              <RefreshCwIcon aria-hidden className={cn("size-3.5", isMinting && "animate-spin")} />
              {isMinting ? gt`Generating…` : gt`New code`}
            </Button>
            {credential !== null && !isExpired ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => copyToClipboard(credential, { value: credential })}
              >
                {isCodeCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                {isCodeCopied ? gt`Copied` : gt`Copy code`}
              </Button>
            ) : null}
            <Button size="sm" onClick={() => handleOpenChange(false)}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
