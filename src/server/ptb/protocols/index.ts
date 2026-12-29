import { aftermath } from "./aftermath";
import { alphafi } from "./alphafi";
import { alphalend } from "./alphalend";
import { bucket } from "./bucket";
import { fluidBuilder } from "./fluid";
import { haedal } from "./haedal";
import { kai } from "./kai";
import { navi } from "./navi";
import { scallop } from "./scallop";
import { suilend } from "./suilend";
import type { ProtocolBuilder } from "./types";
import { typus } from "./typus";
import { volo } from "./volo";

/** Builders by protocol id, one per protocol in src/lib/protocols.ts. */
export const BUILDERS: Record<string, ProtocolBuilder> = {
  navi,
  suilend,
  scallop,
  alphalend,
  fluid: fluidBuilder,
  bucket,
  aftermath,
  haedal,
  kai,
  typus,
  volo,
  alphafi,
};
