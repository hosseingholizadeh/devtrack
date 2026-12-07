import type { InputHTMLAttributes } from "react";
import { controlClass } from "@/components/ui/control";

type Props = InputHTMLAttributes<HTMLInputElement> & { name: string; label: string; error?: string };

export function AuthField({ name, label, error, ...input }: Props) {
  return (
    <div>
      <label htmlFor={name} className="mb-1.5 block text-sm font-medium">
        {label}
      </label>
      <input
        id={name}
        name={name}
        className={`${controlClass} h-10`}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${name}-error` : undefined}
        {...input}
      />
      {error ? (
        <p id={`${name}-error`} className="mt-1.5 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function AuthAlert({ message }: { message?: string }) {
  return message ? (
    <p role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
      {message}
    </p>
  ) : null;
}
