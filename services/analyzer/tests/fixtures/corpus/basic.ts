import defExport, { helper, type HelperOpt } from "./helper";
import * as utils from "./utils";
import "./polyfill";

export { helper } from "./helper";
export * from "./reexports";

export interface UserRecord {
  id: string;
  label(prefix: string): string;
}

export type UserId = string;

export enum Role {
  ADMIN = "admin",
  MEMBER = "member",
}

export namespace Internal {
  export const version = 1;
}

export class UserService {
  private readonly prefix: string = "u";

  constructor(public count: number) {}

  public async loadUser(id: UserId): Promise<UserRecord> {
    return { id, label: (p: string) => p };
  }
}

export const arrowGreet = (name?: string, ...tags: string[]): string => {
  return name ?? defExport(tags[0]);
};

export function* idGenerator(): Generator<number> {
  yield 1;
}

export let mutableCounter = 0;
