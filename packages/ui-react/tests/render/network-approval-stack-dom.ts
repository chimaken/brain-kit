import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";
import { act } from "react";

export function registerNetworkApprovalStackDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register();
  }
  enterActEnvironment();
}

registerNetworkApprovalStackDom();

export async function unregisterNetworkApprovalStackDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      await act(async () => {});
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
