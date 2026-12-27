import {
  ArrowUpRight,
  Attachment,
  Bank,
  Check,
  Clock,
  Compass,
  Copy,
  CreditCard,
  Download,
  Flash,
  Headset,
  Home,
  Leaf,
  Lock,
  LogOut,
  Microphone,
  MultiplePages,
  NavArrowDown,
  NavArrowLeft,
  NavArrowRight,
  Network,
  Page,
  PiggyBank,
  Plus,
  PlusCircle,
  RefreshDouble,
  StatsUpSquare,
  Tv,
  User,
  Wallet,
  WarningTriangle,
  Wifi,
  Xmark,
} from "iconoir-react";
import type { ComponentType, SVGProps } from "react";

type IconComponent = ComponentType<SVGProps<SVGSVGElement>>;

const MAP: Record<string, IconComponent> = {
  home: Home,
  account_balance_wallet: Wallet,
  north_east: ArrowUpRight,
  add: Plus,
  add_card: PlusCircle,
  account_balance: Bank,
  check: Check,
  copy: Copy,
  download: Download,
  trending_up: Leaf,
  autorenew: RefreshDouble,
  router: Network,
  wifi: Wifi,
  movie: Tv,
  bolt: Flash,
  credit_card: CreditCard,
  chevron_left: NavArrowLeft,
  chevron_right: NavArrowRight,
  expand_more: NavArrowDown,
  close: Xmark,
  receipt_long: MultiplePages,
  page: Page,
  attach_file: Attachment,
  mic: Microphone,
  graphic_eq: Headset,
  logout: LogOut,
  data_usage: StatsUpSquare,
  person: User,
  cloud_off: WarningTriangle,
  explore_off: Compass,
  lock: Lock,
  manage_accounts: User,
  schedule: Clock,
  savings: PiggyBank,
};

export interface IconProps {
  /** Name from the app icon set. Static UI icons use the icon name, data rows use the stored key. */
  name: string;
  className?: string;
}

/** Iconoir icon. Sizes with the surrounding font size through 1em width and height. */
export function Icon({ name, className }: IconProps) {
  const Component = MAP[name] ?? Compass;
  return <Component aria-hidden="true" width="1em" height="1em" strokeWidth={2.2} className={className} />;
}
