import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { handleRequest } from "../api";
import { lambdaDeps } from "../context";

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const body = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body
    : undefined;
  const res = await handleRequest(lambdaDeps(), {
    method: event.requestContext.http.method,
    path: event.rawPath,
    headers: event.headers as Record<string, string | undefined>,
    body,
    ip: event.requestContext.http.sourceIp,
  });
  return { statusCode: res.status, headers: res.headers, body: res.body };
};
