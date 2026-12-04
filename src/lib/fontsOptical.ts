import { Fraunces } from "next/font/google";

/* In its own file: two Fraunces loaders in one module made the build fail now and then ("next/font/google queries have
   exactly one entry", 3 Dec 2026).
   The Property room's serif: the same Fraunces with its optical-size axis, as the approved mock-up loads it, so that
   each heading is drawn for the size it is shown at. It takes the place of --font-fraunces inside the room only. */
export const frauncesOptical = Fraunces({
  subsets: ["latin"],
  axes: ["opsz"],
  variable: "--font-fraunces",
  display: "swap",
});
