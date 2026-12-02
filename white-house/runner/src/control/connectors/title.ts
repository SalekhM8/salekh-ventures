import { ControlError } from "../errors.js";
import type { Connector, ConnectorCall, ConnectorResult } from "./connector.js";

/**
 * Buying a house's title register (who owns it, and their address for post). AN INTERFACE AND A STUB ONLY. No
 * route to buy one has been set up, no account exists, and nothing here can spend money. Until there is a real
 * provider, a person buys the title themselves and types the owner's name and address into the letter.
 *
 * Not verified, because there is no provider yet: the fee per title, how access is granted, and whether the
 * terms allow the owner's name and address to be used to write to them.
 */

export interface TitleRequest {
  address: string;
  postcode: string;
  titleNumber: string | null;
  /** Unique to this purchase: a provider that accepts one must not charge twice. */
  idempotencyKey: string;
}

export interface TitleRegister {
  /** The provider's own reference for the purchase. */
  reference: string;
  titleNumber: string;
  costPence: number;
  /** The registered owners, each with the address the register gives for them. A name and a postal address: nothing else is kept. */
  owners: { name: string; address: string[] }[];
}

export interface TitleProvider {
  readonly name: string;
  /** What one title costs, in pence, as the provider states it. Needed before a title can be bought without asking. */
  readonly feePence?: number;
  buy(request: TitleRequest): Promise<TitleRegister>;
}

/** A provider for tests: it returns what the test gives it and buys nothing. */
export function createStubTitleProvider(register: Omit<TitleRegister, "reference">): TitleProvider & { bought: TitleRequest[] } {
  const bought: TitleRequest[] = [];
  return {
    name: "stub",
    feePence: register.costPence,
    bought,
    async buy(request) {
      bought.push(request);
      return { reference: `stub-title-${bought.length}`, ...register };
    },
  };
}

/**
 * The gateway's connector for `property.buy_title`. With no provider it refuses: there is nothing to buy from.
 * The register it returns goes into the audit row only (the action's payload is private), never into an event.
 */
export function createTitleConnector(options: { provider: TitleProvider | null }): Connector {
  return {
    async execute(call: ConnectorCall): Promise<ConnectorResult> {
      if (!options.provider) throw new ControlError("title_not_connected", "no title provider is connected: buy the title yourself and type in the owner's name and address");
      const payload = call.payload as { address: string; postcode: string; title_number: string | null; fee_pence: number };
      const register = await options.provider.buy({ address: payload.address, postcode: payload.postcode, titleNumber: payload.title_number, idempotencyKey: call.actionKey });
      return { reference: register.reference, output: { provider: options.provider.name, title_number: register.titleNumber, cost_pence: register.costPence, owners: register.owners } };
    },
  };
}
