import type { RegistrationDenyReason } from "@blossom/domain/registration-policy";
import { useForm } from "@tanstack/react-form";
import {
  createFileRoute,
  Link,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { z } from "zod";
import InformationLine from "~icons/mingcute/information-line";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@/components/ui/card";
import {
  FieldControl,
  FieldError,
  FieldLabel,
  FormField,
} from "@/components/ui/field";
import { Form } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import {
  emailSignUp,
  getNeedsAdminSetup,
  initialAdminSignUp,
} from "@/lib/auth";
import { emailSignUpSchema, initialAdminSignUpSchema } from "@/lib/auth-schema";
import { m } from "@/paraglide/messages";
import { getPublicSettings } from "@/query/settings";

export const Route = createFileRoute("/(auth)/auth/signup")({
  loader: async () => {
    const [settings, needsAdminSetup] = await Promise.all([
      getPublicSettings(),
      getNeedsAdminSetup(),
    ]);
    return { settings, needsAdminSetup };
  },
  component: RouteComponent,
});

function notifyRegistrationDenied(reason: RegistrationDenyReason) {
  toastManager.add({
    type: "error",
    title:
      reason === "closed"
        ? m.auth_signup_closed_title()
        : m.auth_signup_domain_not_allowed_title(),
    description:
      reason === "closed"
        ? m.auth_signup_closed_description()
        : m.auth_signup_domain_not_allowed_description(),
  });
}

/** Shown instead of the form while self-service registration is closed. */
function RegistrationClosed() {
  return (
    <Card className="w-full max-w-xs">
      <CardHeader>
        <CardTitle>{m.auth_signup_closed_title()}</CardTitle>
        <CardDescription>{m.auth_signup_closed_description()}</CardDescription>
      </CardHeader>

      <CardFooter>
        <div className="flex gap-1 text-xs text-muted-foreground">
          <InformationLine className="size-3 h-lh shrink-0" />
          <Link className="underline" to="/auth/login">
            {m.auth_signup_to_login()}
          </Link>
        </div>
      </CardFooter>
    </Card>
  );
}

function RouteComponent() {
  const { settings, needsAdminSetup } = Route.useLoaderData();

  if (settings.registrationMode === "closed") {
    return <RegistrationClosed />;
  }

  return needsAdminSetup ? <InitialAdminSignUpCard /> : <SignUpCard />;
}

/**
 * First-run administrator sign-up. Creates the account with a password so a
 * fresh deployment does not need email delivery configured before bootstrapping.
 */
function InitialAdminSignUpCard() {
  const navigate = useNavigate();
  const router = useRouter();

  const schema = initialAdminSignUpSchema
    .extend({
      confirmPassword: z.string().min(8).max(128),
    })
    .refine((value) => value.password === value.confirmPassword, {
      path: ["confirmPassword"],
      message: m.auth_reset_mismatch(),
    });

  const form = useForm({
    defaultValues: {
      name: "",
      email: "",
      password: "",
      confirmPassword: "",
    },
    validators: {
      onSubmit: schema,
    },
    onSubmit: async ({ value }) => {
      try {
        const result = await initialAdminSignUp({
          data: {
            name: value.name,
            email: value.email,
            password: value.password,
          },
        });

        if (result.ok) {
          await navigate({
            to: result.role === "admin" ? "/admin" : "/dashboard",
          });
          return;
        }

        if (result.reason === "already_initialized") {
          toastManager.add({
            type: "error",
            title: m.auth_signup_admin_already_exists_title(),
            description: m.auth_signup_admin_already_exists_description(),
          });
          await router.invalidate();
          return;
        }

        notifyRegistrationDenied(result.reason);
      } catch {
        toastManager.add({
          type: "error",
          title: m.auth_signup_admin_error(),
        });
      }
    },
  });

  return (
    <Card className="w-full max-w-xs">
      <CardHeader>
        <CardTitle>{m.auth_signup_admin_title()}</CardTitle>
        <CardDescription>{m.auth_signup_admin_description()}</CardDescription>
      </CardHeader>

      <CardPanel className="flex flex-col gap-4">
        <Form form={form} className="flex w-full flex-col gap-4">
          <FormField name="name">
            <FieldLabel>{m.auth_signup_admin_label_name()}</FieldLabel>

            <FieldControl
              render={
                <Input
                  autoComplete="name"
                  placeholder={m.auth_signup_admin_label_name()}
                  type="text"
                />
              }
            />

            <FieldError />
          </FormField>

          <FormField name="email">
            <FieldLabel>{m.auth_signup_label_email()}</FieldLabel>

            <FieldControl
              render={
                <Input
                  autoComplete="email"
                  placeholder={m.auth_signup_label_email()}
                  type="email"
                />
              }
            />

            <FieldError />
          </FormField>

          <FormField name="password">
            <FieldLabel>{m.auth_signup_admin_label_password()}</FieldLabel>

            <FieldControl
              render={
                <Input
                  autoComplete="new-password"
                  placeholder={m.auth_signup_admin_label_password()}
                  type="password"
                />
              }
            />

            <FieldError />
          </FormField>

          <FormField name="confirmPassword">
            <FieldLabel>
              {m.auth_signup_admin_label_confirm_password()}
            </FieldLabel>

            <FieldControl
              render={
                <Input
                  autoComplete="new-password"
                  placeholder={m.auth_signup_admin_label_confirm_password()}
                  type="password"
                />
              }
            />

            <FieldError />
          </FormField>

          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button className="w-full" type="submit" loading={isSubmitting}>
                {m.auth_signup_admin_button()}
              </Button>
            )}
          </form.Subscribe>
        </Form>
      </CardPanel>

      <CardFooter>
        <div className="flex gap-1 text-xs text-muted-foreground">
          <InformationLine className="size-3 h-lh shrink-0" />
          <Link className="underline" to="/auth/login">
            {m.auth_signup_to_login()}
          </Link>
        </div>
      </CardFooter>
    </Card>
  );
}

function SignUpCard() {
  const form = useForm({
    defaultValues: {
      email: "",
    },
    validators: {
      onSubmit: emailSignUpSchema,
    },
    onSubmit: async ({ value }) => {
      try {
        const result = await emailSignUp({ data: value });

        if (result.status) {
          toastManager.add({
            type: "success",
            title: m.auth_signup_mail_sent_title(),
            description: m.auth_signup_mail_sent_description(),
          });
        } else if (result.reason) {
          notifyRegistrationDenied(result.reason);
        }
      } catch {
        toastManager.add({
          type: "error",
          title: m.auth_signup_delivery_error(),
        });
      }
    },
  });

  return (
    <Card className="w-full max-w-xs">
      <CardHeader>
        <CardTitle>{m.auth_signup_title()}</CardTitle>
        <CardDescription>{m.auth_signup_description()}</CardDescription>
      </CardHeader>

      <CardPanel className="flex flex-col gap-4">
        <Form form={form} className="flex w-full flex-col gap-4">
          <FormField name="email">
            <FieldLabel>{m.auth_signup_label_email()}</FieldLabel>

            <FieldControl
              render={
                <Input placeholder={m.auth_signup_label_email()} type="text" />
              }
            />

            <FieldError />
          </FormField>

          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button className="w-full" type="submit" loading={isSubmitting}>
                {m.auth_signup_button()}
              </Button>
            )}
          </form.Subscribe>
        </Form>
      </CardPanel>

      <CardFooter>
        <div className="flex gap-1 text-xs text-muted-foreground">
          <InformationLine className="size-3 h-lh shrink-0" />
          <Link className="underline" to="/auth/login">
            {m.auth_signup_to_login()}
          </Link>
        </div>
      </CardFooter>
    </Card>
  );
}
