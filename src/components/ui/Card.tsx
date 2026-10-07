import { type HTMLAttributes } from "react";

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  padding?: "sm" | "md" | "lg";
  /** Light is the homepage plan cards. Every other caller stays on the dark shell. */
  tone?: "dark" | "light";
}

const paddingClasses = {
  sm: "p-3",
  md: "p-5",
  lg: "p-8"
};

export function Card({ padding = "md", tone = "dark", className = "", children, ...props }: CardProps) {
  return (
    <div
      className={[
        tone === "light"
          ? "rounded-xl border border-deep-ink/10 bg-surface-card"
          : "rounded-xl border border-parchment/10 bg-deep-ink/75 backdrop-blur-sm",
        paddingClasses[padding],
        className
      ].join(" ")}
      {...props}
    >
      {children}
    </div>
  );
}
