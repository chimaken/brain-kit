import { expect, test } from "bun:test";
import config from "../.storybook/main";

test("Storybook disables telemetry for dev, build and browser tests", () => {
  expect(config.core).toHaveProperty("disableTelemetry", true);
});
