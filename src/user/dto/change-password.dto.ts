import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

export class ChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  readonly currentPassword!: string;

  @IsString()
  @MaxLength(72)
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/, {
    message:
      'Password must have 8+ characters, uppercase, lowercase, number and special character',
  })
  readonly newPassword!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(72)
  readonly repeatNewPassword!: string;
}
