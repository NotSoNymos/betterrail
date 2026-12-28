import { createContext } from "react";

export const PageRetention = createContext<((retain: boolean) => void) | null>(null);
