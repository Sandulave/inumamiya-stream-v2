import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const port = process.env.PORT ?? 3001;
  // The single-host deployment can isolate the API behind the local proxy.
  // Leave the previous binding intact for existing container deployments.
  const bindAddress = process.env.API_BIND_ADDRESS?.trim();
  if (bindAddress) await app.listen(port, bindAddress);
  else await app.listen(port);
}
void bootstrap();
