import { Suspense, lazy } from "react";

// The Markdown renderer is about a fifth of the app; load it with the first prose shown.
const ReactMarkdown = lazy(() => import("react-markdown"));

/**
 * Markdown from the owner or an agent. Raw HTML is dropped; `plain` also drops links and
 * images, for agent replies. Until the renderer loads, the text shows as written.
 */
export function Markdown({ children, plain }: { children: string; plain?: boolean }) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap">{children}</p>}>
      <ReactMarkdown
        skipHtml
        disallowedElements={plain ? ["img", "a"] : undefined}
        unwrapDisallowed={plain}
      >
        {children}
      </ReactMarkdown>
    </Suspense>
  );
}
