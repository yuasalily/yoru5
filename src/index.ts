export { ChatRoom } from "./chat-room";

export default {
  fetch(_request: Request): Response {
    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler;
