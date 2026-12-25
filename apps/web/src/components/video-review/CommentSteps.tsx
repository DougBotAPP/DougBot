import type { useCommentSteps } from "@dougbot/client/lib/review-comments";
import { Button } from "@dougbot/ui";
import type { ReviewWords } from "./words";
import "./comment-steps.css";

export function CommentSteps({ steps, w }: { steps: ReturnType<typeof useCommentSteps>; w: ReviewWords }) {
  if (!steps.count) return null;
  return (
    <div className="vr-comments">
      <div aria-live="polite" aria-atomic="true" className="vr-comments__summary">
        <strong className="small">{steps.label}</strong>
        {steps.text && <p className="small">{steps.text}</p>}
      </div>
      <div className="vr-comments__buttons">
        <Button
          size="sm"
          iconOnly
          icon="chevronLeft"
          aria-label={w.previousComment}
          title={w.previousComment}
          disabled={!steps.previous}
          onClick={() => steps.go(steps.previous)}
        />
        <Button
          size="sm"
          iconOnly
          icon="chevronRight"
          aria-label={w.nextComment}
          title={w.nextComment}
          disabled={!steps.next}
          onClick={() => steps.go(steps.next)}
        />
      </div>
    </div>
  );
}
