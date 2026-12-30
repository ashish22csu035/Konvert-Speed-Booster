import { describeScore } from "../../audits/format";

// Lighthouse's own score colours (pass, average, fail) and a neutral grey.
const RING_COLORS = {
  success: "#0c8a4c",
  warning: "#c27c00",
  critical: "#d72c0d",
  neutral: "#8a8a8a",
};
const SIZE = 88;
const STROKE = 8;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * A circular 0–100 Lighthouse score, coloured by Lighthouse's bands, with
 * the rating as text underneath (colour is never the only signal). A missing
 * score shows an empty grey ring and "—", never 0.
 *
 * @param {{ label: string, score: number | null | undefined }} props
 */
export function ScoreGauge({ label, score }) {
  const { label: rating, tone } = describeScore(score);
  const hasScore = typeof score === "number";
  const filled = hasScore ? (Math.max(0, Math.min(100, score)) / 100) * CIRCUMFERENCE : 0;

  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="small-200" alignItems="center">
        <svg
          width={SIZE}
          height={SIZE}
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          role="img"
          aria-label={`${label}: ${hasScore ? `${score} out of 100` : "not available"}, ${rating}`}
        >
          <circle cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} fill="none" stroke="#e3e3e3" strokeWidth={STROKE} />
          {hasScore && (
            <circle
              cx={SIZE / 2}
              cy={SIZE / 2}
              r={RADIUS}
              fill="none"
              stroke={RING_COLORS[tone]}
              strokeWidth={STROKE}
              strokeLinecap="round"
              strokeDasharray={`${filled} ${CIRCUMFERENCE}`}
              transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
            />
          )}
          <text
            x="50%"
            y="50%"
            dominantBaseline="central"
            textAnchor="middle"
            fontSize="24"
            fontWeight="600"
            fill="#303030"
          >
            {hasScore ? score : "—"}
          </text>
        </svg>
        <s-text type="strong">{label}</s-text>
        <s-badge tone={tone}>{rating}</s-badge>
      </s-stack>
    </s-box>
  );
}
