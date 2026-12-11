import { useState } from "react";

export function CounterCard() {
  const [count] = useState(0);
  return <section>{count}</section>;
}
