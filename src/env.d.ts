/// <reference types="@super-productivity/plugin-api/global" />
declare const BUILD_ID: string;

interface Window {
  readonly telosProtectedKr?: import('./platform/assistant-kr-read').ProtectedKrReadPort;
}
