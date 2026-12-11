import React from "react";

export interface ButtonProps {
  label: string;
}

export const PrimaryButton = ({ label }: ButtonProps) => {
  return <button type="button">{label}</button>;
};

export default function AppShell() {
  return <PrimaryButton label="Go" />;
}
