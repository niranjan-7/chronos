import { Module } from '@nestjs/common';
import { RoutingModule } from '../routing/routing.module';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [RoutingModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}
