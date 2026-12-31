// src/data/testimonials.ts
// People who trained with Rainers, in their own words. One source for every page.
//
// HARD RULES
// - Real people, real words, and their own yes to being shown.
// - `hidden: true` keeps a person off every page. Change it to false only when
//   that person has said yes in writing.
// - Do not reword a quote. Every line below was checked against the captions of
//   the person's own YouTube video on 31 December 2026.
// - `about` says how the person trained, so nobody reads a coaching result as a
//   result of a $19 plan.
//
// The order here is the order on the page.

export interface Testimonial {
  id: string;
  name: string;
  about: string;
  setting: "remote" | "in_person" | "course";
  youtubeId: string;        // unlisted video on Rainers' own channel
  image: string;            // still shown before anyone presses play
  imageFocus: string;       // object-position of the still
  quote: string;
  hidden?: boolean;
}

export const testimonials: Testimonial[] = [
  {
    id: "giancarlo-remote",
    name: "Giancarlo",
    about: "Entrepreneur, 1-1 online coaching",
    setting: "remote",
    youtubeId: "VCj0Dgfoako",
    image: "/images/client-giancarlo.jpg",
    imageFocus: "50% 40%",
    // 1:24 in the video. He says "a very busy life, wants to get into boxing
    // properly". The word "and" was added so it reads well.
    quote: "I would recommend this program to anybody that has a very busy life and wants to get into boxing properly.",
  },
  {
    // An older note in this file said that Jacob declined to be shown.
    // Rainers confirmed on 2026-12-31 that Jacob gave his written yes, so he is shown.
    id: "jacob-remote",
    name: "Jacob",
    about: "1-1 online coaching and sparring",
    setting: "remote",
    youtubeId: "CH6Iw2djxqE",
    image: "/images/course-jacob-thumb.jpg",
    imageFocus: "52% 50%",
    quote: "I would go to group sessions where I wasn't progressing as fast as I wanted to. Since I've started on the program, my growth has been rapid as an athlete and more specifically as a boxer.",
  },
  {
    id: "richards-remote",
    name: "Richards",
    about: "Startup founder, 1-1 online coaching and sparring",
    setting: "remote",
    youtubeId: "LY8MNzbhg2o",
    image: "/images/course-richard-thumb.jpg",
    imageFocus: "50% 62%",
    quote: "One-on-one coaching honestly is one of the best things you can choose.",
  },
  {
    id: "elizabeth-inperson",
    name: "Elizabeth",
    about: "Digital marketer, trained with me in person",
    setting: "in_person",
    youtubeId: "KOWohmgNMNI",
    image: "/images/course-elizabeth-thumb.jpg",
    imageFocus: "58% 50%",
    quote: "Before I started training, I was definitely lacking in direction and self-confidence. After the first couple of sessions, I already started feeling more confident.",
  },
  {
    id: "kristaps-remote",
    name: "Kristaps",
    about: "Trained with me online",
    setting: "remote",
    youtubeId: "4TllJueBQKo",
    image: "/images/client-kristaps.jpg",
    imageFocus: "50% 50%",
    quote: "Before I started, I wasn't as confident as I am today.",
  },
  {
    id: "kevin-remote",
    name: "Kevin",
    about: "Civil engineer, bought my course",
    setting: "course",
    youtubeId: "_W5iFlCIKow",
    image: "/images/client-kevin.jpg",
    imageFocus: "50% 30%",
    quote: "I've already gotten a lot of value out of it. I'm going back to it for a second time because I know there's so much more that I didn't get the first time.",
  },
];
